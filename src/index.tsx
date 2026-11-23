#!/usr/bin/env bun
import { createInterface } from "node:readline/promises";
import React from "react";
import { render } from "ink";
import { VastClient } from "./api/vast.ts";
import { loadConfig, loadSecrets, loadSessionState } from "./config/store.ts";
import {
  backupActiveVm,
  connectMoonlight,
  downActiveVm,
  formatBytes,
  formatDuration,
  getActiveStatus,
  formatSyncSummary,
  destroyInstanceById,
  inspectExistingSession,
  isStoppedInstance,
  listAccountInstances,
  othersWarning,
  statusMoney,
  openVmWebUi,
  provisionAndBoot,
  resolveTargetOffer,
  resumeStoppedVm,
  runInitWizard,
  waitForVmReady,
} from "./lifecycle.ts";
import { formatRate, formatRunway, moneyLine, runwayHours, totalBurn } from "./billing.ts";
import { loadRecentMachines } from "./config/recents.ts";
import { runDoctor } from "./doctor.ts";
import { formatAgo, formatClock, nextSyncText, parseResticTime, runRow } from "./syncView.ts";
import { App } from "./tui/App.tsx";
import { TeardownCountdown } from "./tui/TeardownCountdown.tsx";

function printHelp() {
  console.log(`vast-personal — Ephemeral Cloud GPU Workstation CLI

Usage:
  vast-personal                           Launch interactive TUI
  vast-personal tui                       Launch interactive TUI
  vast-personal init                      Interactive setup wizard
  vast-personal up [machine_id|--recent|--auto] [--disk <gb>]
                                          Rent, provision, and launch Moonlight.
                                          Default: a recent machine within max $/hr,
                                          else the cheapest match. --auto skips recents.
                                          (resumes an existing/stopped VM instead)
  vast-personal down [--force]            Backup via restic and destroy VM
  vast-personal backup                    Run an on-demand restic sync now
                                          (the VM also syncs itself every 5 min)
  vast-personal connect                   Re-launch Moonlight against active VM
  vast-personal status [-v]               Active VM, cost, Tailscale & sync status
                                          (-v adds sync history & snapshots)
  vast-personal web                       Open the VM status page in a browser
  vast-personal logs                      Fetch Vast.ai console logs for active VM
  vast-personal recent                    Machines you rented before (+ live price)
  vast-personal instances                 Every instance on the account, credit & burn
  vast-personal stop <id>                 Stop an instance (disk kept, still billed)
  vast-personal start <id>                Start a stopped instance
  vast-personal destroy <id> [--force] [--yes]
                                          Destroy any instance; the tracked VM is
                                          backed up first unless --force
  vast-personal doctor                    Check keys, credit, Tailscale, Moonlight, R2
`);
}

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

function promptTeardown(seconds: number): Promise<"keep" | "destroy"> {
  return new Promise((resolve) => {
    const inst = render(
      <TeardownCountdown
        seconds={seconds}
        onKeep={() => {
          inst.unmount();
          resolve("keep");
        }}
        onDestroy={() => {
          inst.unmount();
          resolve("destroy");
        }}
      />,
    );
  });
}

async function runPostStreamTeardown(
  vast: VastClient,
  seconds: number,
  streamResult: { exitCode: number; elapsedMs: number },
) {
  if (streamResult.exitCode !== 0 || streamResult.elapsedMs < 3000) {
    console.log("Moonlight exited immediately or with an error — skipping auto-destroy prompt.");
    return;
  }
  const choice = await promptTeardown(seconds);
  if (choice === "keep") {
    console.log("Keeping VM running. Run `vast-personal down` when finished.");
    return;
  }
  const cfg = loadConfig();
  await downActiveVm(vast, cfg, { onLog: (m) => console.log(m) });
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }

  if (cmd === "init") {
    await runInitWizard();
    return;
  }

  const cfg = loadConfig();
  const secrets = loadSecrets();
  const vast = new VastClient(secrets.VAST_API_KEY);

  if (!cmd || cmd === "tui") {
    const enterAltScreen = "\x1b[?1049h\x1b[2J\x1b[H";
    const leaveAltScreen = "\x1b[?1049l";
    let restored = false;
    const restore = () => {
      if (restored) return;
      restored = true;
      process.stdout.write(leaveAltScreen);
    };

    process.stdout.write(enterAltScreen);
    process.once("SIGINT", restore);
    process.once("SIGTERM", restore);

    const inst = render(<App vast={vast} initialConfig={cfg} secrets={secrets} />);
    try {
      await inst.waitUntilExit();
    } finally {
      restore();
    }
    return;
  }

  if (cmd === "up") {
    const existing = await inspectExistingSession(vast, cfg);
    let lastStage = "";
    const logProgress = (p: { stage: string; detail: string }) => {
      const line = `[${p.stage}] ${p.detail}`;
      if (line !== lastStage) {
        console.log(line);
        lastStage = line;
      }
    };

    if (existing.kind === "ready") {
      if (existing.stopped) {
        console.log(`Instance #${existing.instance.id} is stopped (disk retained). Starting it...`);
        const { host } = await resumeStoppedVm(vast, cfg, secrets, existing.state, logProgress);
        const res = await connectMoonlight(vast, cfg, host);
        await runPostStreamTeardown(vast, cfg.teardown_seconds, res);
        return;
      }
      console.log(`Instance #${existing.instance.id} is already running. Connecting...`);
      const res = await connectMoonlight(vast, cfg, existing.host);
      await runPostStreamTeardown(vast, cfg.teardown_seconds, res);
      return;
    }

    if (existing.kind === "booting") {
      console.log(`Resuming boot for existing instance #${existing.instance.id}...`);
      const { host } = await waitForVmReady(vast, cfg, secrets, existing.state, logProgress);
      const res = await connectMoonlight(vast, cfg, host);
      await runPostStreamTeardown(vast, cfg.teardown_seconds, res);
      return;
    }

    const upArgs = args.slice(1);
    const diskFlagIdx = upArgs.indexOf("--disk");
    const diskValueIdx = diskFlagIdx === -1 ? -1 : diskFlagIdx + 1;
    let effectiveCfg = cfg;
    if (diskFlagIdx !== -1) {
      const diskVal = Math.round(Number(upArgs[diskFlagIdx + 1]));
      if (!Number.isFinite(diskVal) || diskVal < 20) {
        console.error("Invalid --disk value (must be >= 20 GB).");
        process.exit(1);
      }
      effectiveCfg = {
        ...cfg,
        disk_gb: diskVal,
        filters: { ...cfg.filters, min_disk: diskVal },
      };
    }

    const arg = upArgs.find((a, idx) => a !== "--disk" && idx !== diskValueIdx);
    const target =
      arg === "--recent"
        ? { recentOnly: true }
        : arg === "--auto"
          ? { auto: true }
          : arg && /^\d+$/.test(arg)
            ? { machineId: Number(arg) }
            : {};

    const offer = await resolveTargetOffer(vast, effectiveCfg, target);
    const { host } = await provisionAndBoot(vast, effectiveCfg, secrets, offer, logProgress);
    const res = await connectMoonlight(vast, cfg, host);
    await runPostStreamTeardown(vast, cfg.teardown_seconds, res);
    return;
  }

  if (cmd === "connect") {
    const res = await connectMoonlight(vast, cfg);
    await runPostStreamTeardown(vast, cfg.teardown_seconds, res);
    return;
  }

  if (cmd === "backup") {
    console.log("Running restic backup via VM agent...");
    const res = await backupActiveVm(vast, cfg);
    if (res.output) console.log(res.output);
    if (!res.ok) {
      console.error(`Backup failed with exit code ${res.exit_code}.`);
      process.exit(1);
    }
    console.log("Backup complete.");
    return;
  }

  if (cmd === "down") {
    const force = args.includes("--force");
    await downActiveVm(vast, cfg, { force, onLog: (m) => console.log(m) });
    return;
  }

  if (cmd === "web") {
    const url = await openVmWebUi(vast, cfg);
    console.log(`Opened ${url}`);
    return;
  }

  if (cmd === "logs") {
    const st = await getActiveStatus(vast, cfg);
    if (!st.instance) {
      console.log("No active Vast.ai instance.");
      return;
    }
    console.log(`Fetching Vast.ai console logs for instance #${st.instance.id}...`);
    const logs = await vast.getInstanceLogs(st.instance.id, 150);
    console.log(logs || "(no logs returned yet)");
    return;
  }

  if (cmd === "status") {
    const st = await getActiveStatus(vast, cfg);
    const money = statusMoney(st);
    const warning = othersWarning(st.others);
    if (!st.instance) {
      console.log("No active Vast.ai instance.");
      console.log(`Cost:       ${moneyLine(money)}`);
      if (warning) console.log(`WARNING:    ${warning} (see \`vast-personal instances\`)`);
      return;
    }
    const i = st.instance;
    const tracked = st.state?.instance_id === i.id;
    console.log(
      `Instance:   #${i.id} (${isStoppedInstance(i) ? "stopped" : i.actual_status || "unknown"})${tracked ? "" : " · NOT tracked by this Mac (no agent token)"}`,
    );
    console.log(`GPU:        ${i.gpu_name} · ${i.geolocation} (m:${i.machine_id})`);
    console.log(`Uptime:     ${formatDuration(st.uptimeSeconds)}`);
    console.log(`Cost:       ${moneyLine(money)}${money.level !== "ok" ? "  <-- LOW CREDIT" : ""}`);
    if (warning) console.log(`WARNING:    ${warning} (see \`vast-personal instances\`)`);
    console.log(
      `Tailscale:  ${
        !st.localTailscale.ok
          ? `THIS MAC: ${st.localTailscale.problem}`
          : st.peer?.online
          ? `${st.peer.connection}${st.peer.relay ? ` (${st.peer.relay})` : ""} · ${st.host}`
          : "offline / direct"
      }`,
    );
    console.log(`Ping:       ${st.pingMs != null ? `${st.pingMs.toFixed(1)} ms` : "n/a"}`);
    console.log(
      `VM Agent:   ${st.agent ? `${st.agent.stage} (Sunshine: ${st.agent.sunshine_ready ? "ready" : "not ready"})` : "unreachable"}`,
    );
    if (st.agent?.disk) {
      console.log(`VM Disk:    ${formatBytes(st.agent.disk.used)} used / ${formatBytes(st.agent.disk.total)}`);
    }
    if (st.agent) console.log(`Sync:       ${formatSyncSummary(st.agent.sync, st.agent.now)}`);
    const sync = st.agent?.sync;
    if (sync && (args.includes("-v") || args.includes("--verbose"))) {
      console.log(`            ${nextSyncText(sync, st.agent?.now)}`);
      console.log("\nRecent syncs:");
      for (const run of (sync.history ?? []).slice(0, 12)) {
        const row = runRow(run, st.agent?.now);
        console.log(`  ${row.ok ? "ok  " : "FAIL"} ${row.when.padEnd(13)} ${row.trigger.padEnd(10)} ${row.detail}`);
      }
      console.log(`\nSnapshots (${sync.snapshots.length}, keep ${sync.retention ?? `last ${sync.keep_last}`}):`);
      for (const snap of sync.snapshots) {
        const ms = parseResticTime(snap.time);
        console.log(`  ${snap.id}  ${ms != null ? formatClock(ms) : snap.time}`);
      }
      if (sync.last_prune_error) console.log(`\nLast prune failed: ${sync.last_prune_error}`);
    }
    return;
  }

  if (cmd === "recent") {
    const recents = loadRecentMachines();
    if (recents.length === 0) {
      console.log("No machines rented yet.");
      return;
    }
    const offers = await vast.getOffersForMachines(recents.map((r) => r.machine_id));
    console.log(
      `${"MACHINE".padEnd(9)}${"STATUS".padEnd(11)}${"GPU".padEnd(18)}${"LOC".padEnd(6)}${"$/HR NOW".padEnd(10)}${"LAST PAID".padEnd(11)}${"LAST USED".padEnd(12)}USES`,
    );
    for (const r of recents) {
      const mine = offers.filter((o) => o.machine_id === r.machine_id);
      const offer = mine.find((o) => o.rentable) ?? mine[0];
      const status = !offer ? "offline" : offer.rentable ? "available" : "rented";
      console.log(
        [
          String(r.machine_id).padEnd(9),
          status.padEnd(11),
          (offer?.gpu_name || r.gpu_name || "-").slice(0, 17).padEnd(18),
          (offer?.geolocation || r.geolocation || "-").slice(0, 5).padEnd(6),
          (offer ? `$${offer.dph_total.toFixed(2)}` : "-").padEnd(10),
          (r.dph_total != null ? `$${r.dph_total.toFixed(2)}` : "-").padEnd(11),
          (r.last_used_at ? formatAgo(Date.parse(r.last_used_at)) : "never").padEnd(12),
          String(r.sessions),
        ].join(""),
      );
    }
    console.log("\nRent one with `vast-personal up <machine_id>` (or `up --recent`).");
    return;
  }

  if (cmd === "instances") {
    const [items, account] = await Promise.all([
      listAccountInstances(vast),
      vast.getAccount().catch(() => null),
    ]);
    const burn = totalBurn(items.map((i) => i.instance));
    console.log(
      account
        ? `Credit $${account.credit.toFixed(2)} · burning ${formatRate(burn)} · ${formatRunway(runwayHours(account.credit, burn))}`
        : "Credit unavailable (Vast account endpoint failed).",
    );
    if (items.length === 0) {
      console.log("No instances on the account — nothing is billing.");
      return;
    }
    console.log(`\n${"ID".padEnd(11)}${"STATE".padEnd(12)}${"GPU".padEnd(18)}${"NOW".padEnd(14)}${"AGE".padEnd(13)}TRACKING`);
    for (const it of items) {
      const i = it.instance;
      const state = isStoppedInstance(i) ? "stopped" : i.actual_status || "starting";
      const age = i.start_date ? formatDuration(Math.max(0, Math.round(Date.now() / 1000 - i.start_date))) : "?";
      console.log(
        [
          `#${i.id}`.padEnd(11),
          state.padEnd(12),
          (i.gpu_name || "?").slice(0, 17).padEnd(18),
          formatRate(it.burn.perHour).padEnd(14),
          age.padEnd(13),
          it.tracked ? "tracked" : "UNTRACKED",
          i.label ? ` (${i.label})` : "",
        ].join(""),
      );
    }
    if (items.some((i) => !i.tracked)) {
      console.log("\nUntracked instances have no agent token on this Mac: stop or destroy them by id.");
    }
    return;
  }

  if (cmd === "stop" || cmd === "start" || cmd === "destroy") {
    const id = Number(args.slice(1).find((a) => /^\d+$/.test(a)));
    if (!Number.isInteger(id) || id <= 0) {
      console.error(`Usage: vast-personal ${cmd} <instance_id>${cmd === "destroy" ? " [--force] [--yes]" : ""}`);
      process.exit(1);
    }
    const inst = await vast.getInstance(id);
    if (!inst) throw new Error(`Instance #${id} not found on this account.`);
    const tracked = loadSessionState()?.instance_id === id;
    if (cmd === "stop") {
      if (isStoppedInstance(inst)) return console.log(`Instance #${id} is already stopped.`);
      await vast.stopInstance(id);
      console.log(
        `Stop requested for #${id}. Its disk is kept and still billed (${formatRate(inst.storage_total_cost ?? 0)}).`,
      );
      return;
    }
    if (cmd === "start") {
      if (!isStoppedInstance(inst)) return console.log(`Instance #${id} is not stopped.`);
      if (tracked) {
        console.log("This is the tracked VM; use `vast-personal up` to start it and reconnect.");
        return;
      }
      await vast.startInstance(id);
      console.log(`Start requested for #${id}.`);
      return;
    }
    const force = args.includes("--force") || !tracked;
    if (!args.includes("--yes")) {
      const what = tracked
        ? force
          ? "WITHOUT a backup (changes since the last snapshot are lost)"
          : "after a restic backup"
        : "(not tracked by this Mac, so no backup is possible)";
      const ok = await confirm(`Destroy #${id} (${inst.gpu_name}, ${formatRate(inst.dph_total)}) ${what}? [y/N] `);
      if (!ok) return console.log("Cancelled.");
    }
    await destroyInstanceById(vast, cfg, id, { force, onLog: (m) => console.log(m) });
    return;
  }

  if (cmd === "doctor") {
    const checks = await runDoctor(vast, cfg, secrets);
    const icon = { ok: "✓", warn: "!", fail: "✗" } as const;
    for (const c of checks) {
      console.log(`${icon[c.level]} ${c.name.padEnd(17)} ${c.detail}`);
      if (c.hint) console.log(`  ${"".padEnd(17)} → ${c.hint}`);
    }
    if (checks.some((c) => c.level === "fail")) process.exit(1);
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  const cmd = process.argv[2];
  const state = cmd === "up" || cmd === "connect" ? loadSessionState() : null;
  if (state) {
    console.error(
      `\nInstance #${state.instance_id} may still be running (and billing). Inspect with \`vast-personal status\` / \`vast-personal logs\`, resume with \`vast-personal up\`, or destroy with \`vast-personal down [--force]\`.`,
    );
  }
  process.exit(1);
});
