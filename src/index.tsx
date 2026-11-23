#!/usr/bin/env bun
import React from "react";
import { render } from "ink";
import { VastClient } from "./api/vast.ts";
import { loadConfig, loadSecrets, loadSessionState } from "./config/store.ts";
import {
  backupActiveVm,
  connectMoonlight,
  downActiveVm,
  formatDuration,
  getActiveStatus,
  formatSyncSummary,
  inspectExistingSession,
  openVmWebUi,
  provisionAndBoot,
  resolveTargetOffer,
  resumeStoppedVm,
  runInitWizard,
  waitForVmReady,
} from "./lifecycle.ts";
import { App } from "./tui/App.tsx";
import { TeardownCountdown } from "./tui/TeardownCountdown.tsx";

function printHelp() {
  console.log(`vast-personal — Ephemeral Cloud GPU Workstation CLI

Usage:
  vast-personal                           Launch interactive TUI
  vast-personal tui                       Launch interactive TUI
  vast-personal init                      Interactive setup wizard
  vast-personal up [machine_id|--fav|--auto] [--disk <gb>]
                                          Rent, provision, and launch Moonlight
                                          (resumes an existing/stopped VM instead)
  vast-personal down [--force]            Backup via restic and destroy VM
  vast-personal backup                    Run an on-demand restic sync now
                                          (the VM also syncs itself every 5 min)
  vast-personal connect                   Re-launch Moonlight against active VM
  vast-personal status                    Show active VM, Tailscale & sync status
  vast-personal web                       Open the VM status page in a browser
  vast-personal logs                      Fetch Vast.ai console logs for active VM
`);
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
      arg === "--fav"
        ? { favOnly: true }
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
    if (!st.instance) {
      console.log("No active Vast.ai instance.");
      return;
    }
    const i = st.instance;
    console.log(`Instance:   #${i.id} (${i.actual_status || "unknown"})`);
    console.log(`GPU:        ${i.gpu_name} · ${i.geolocation} (m:${i.machine_id})`);
    console.log(`Uptime:     ${formatDuration(st.uptimeSeconds)}`);
    console.log(`Burn Rate:  $${i.dph_total.toFixed(2)}/hr (est. $${st.estimatedCost.toFixed(3)})`);
    console.log(
      `Tailscale:  ${
        st.peer?.online
          ? `${st.peer.connection}${st.peer.relay ? ` (${st.peer.relay})` : ""} · ${st.host}`
          : "offline / direct"
      }`,
    );
    console.log(`Ping:       ${st.pingMs != null ? `${st.pingMs.toFixed(1)} ms` : "n/a"}`);
    console.log(
      `VM Agent:   ${st.agent ? `${st.agent.stage} (Sunshine: ${st.agent.sunshine_ready ? "ready" : "not ready"})` : "unreachable"}`,
    );
    if (st.agent) console.log(`Sync:       ${formatSyncSummary(st.agent.sync, st.agent.now)}`);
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
