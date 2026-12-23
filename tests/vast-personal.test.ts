import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { VmAgentClient } from "../src/api/agent.ts";
import { parseS3Repository } from "../src/api/assets.ts";
import { describeLocalTailscale, getTailscaleSnapshot } from "../src/api/tailscale.ts";
import {
  costPerTb,
  expandGeolocationFilter,
  VastClient,
  type VastOffer,
} from "../src/api/vast.ts";
import {
  destroyInstanceById,
  downActiveVm,
  inspectExistingSession,
  isTailnetHost,
  listAccountInstances,
  provisionAndBoot,
  requireLocalTailscale,
  resolveTargetOffer,
  resumeStoppedVm,
  waitForVmReady,
} from "../src/lifecycle.ts";
import {
  billedSpend,
  currentBurn,
  formatRate,
  formatRunway,
  moneyLine,
  moneySummary,
  runwayHours,
  runwayLevel,
} from "../src/billing.ts";
import { forgetRecentMachine, loadRecentMachines, recordRecentMachine } from "../src/config/recents.ts";
import { repoConfigKey } from "../src/doctor.ts";
import { nextSyncText, parseResticTime, runRow, vmToLocalMs } from "../src/syncView.ts";
import { classifyOffers, missedTargets, netSpeed, relaxedFilters } from "../src/search.ts";
import {
  clearSessionState,
  configPaths,
  loadConfig,
  loadSecrets,
  loadSessionState,
  normalizeResticRepository,
  saveConfig,
  saveSecrets,
  saveSessionState,
} from "../src/config/store.ts";
import { getConfigDir, resolveMoonlight, resolveTailscale } from "../src/platform.ts";
import {
  buildOnstartInnerScript,
  buildOnstartScript,
} from "../src/scripts/onstart.ts";

const HELPER_PATH = join(import.meta.dir, "../src/scripts/vm_helper.py");
const ONSTART_OPTS = {
  hostname: "vast-gpu",
  agentPort: 47999,
  helperUrl: "https://r2.example.com/bucket/vast-personal-assets/vm_helper.py?X-Amz-Signature=abc&X-Amz-Expires=604800",
};

let tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vast-personal-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.VAST_PERSONAL_CONFIG_DIR;
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
  tempDirs = [];
});

describe("platform adapter", () => {
  test("respects VAST_PERSONAL_CONFIG_DIR and binary overrides", () => {
    process.env.VAST_PERSONAL_CONFIG_DIR = "/tmp/custom-vast-personal";
    expect(getConfigDir()).toBe("/tmp/custom-vast-personal");

    expect(resolveMoonlight("flatpak run com.moonlight_stream.Moonlight")).toEqual({
      bin: "flatpak",
      prefixArgs: ["run", "com.moonlight_stream.Moonlight"],
    });
    expect(resolveTailscale("/usr/local/bin/tailscale")).toBe("/usr/local/bin/tailscale");
  });
});

describe("config & secrets store", () => {
  test("round-trips config.toml, .env (0600), and state.json", () => {
    const dir = makeTempDir();
    process.env.VAST_PERSONAL_CONFIG_DIR = dir;

    const defaults = loadConfig();
    expect(defaults.filters.country).toBe("FR");
    expect(defaults.template_hash_id).toBe("f9bb9652ab48da78a288dc982035ccb4");

    saveConfig({ ...defaults, paths: { moonlight: "/custom/moonlight" } });
    const reloaded = loadConfig();
    expect(reloaded.paths.moonlight).toBe("/custom/moonlight");

    saveSecrets({
      VAST_API_KEY: "vast_key",
      TS_AUTHKEY: "tskey-ephemeral",
      AWS_ACCESS_KEY_ID: "akid",
      AWS_SECRET_ACCESS_KEY: "secret",
      RESTIC_REPOSITORY: "https://r2.example.com/bucket",
      RESTIC_PASSWORD: "p@ss $word!",
    });
    const secrets = loadSecrets();
    expect(secrets.RESTIC_PASSWORD).toBe("p@ss $word!");
    expect(secrets.RESTIC_REPOSITORY).toBe("s3:https://r2.example.com/bucket");
    expect(normalizeResticRepository("s3:https://r2.example.com/bucket")).toBe(
      "s3:https://r2.example.com/bucket",
    );
    expect(normalizeResticRepository("rest:https://rest.example.com/")).toBe(
      "rest:https://rest.example.com/",
    );
    if (process.platform !== "win32") {
      expect(statSync(configPaths().envFile).mode & 0o777).toBe(0o600);
    }

    saveSessionState({
      instance_id: 42,
      machine_id: 152291,
      agent_token: "tok123",
      agent_host: "100.64.0.10",
      started_at: "2026-01-01T00:00:00.000Z",
    });
    expect(loadSessionState()?.instance_id).toBe(42);
    clearSessionState();
    expect(loadSessionState()).toBeNull();
  });
});

describe("onstart script & VM helper delivery", () => {
  test("generates single-line POSIX wrapper + valid bash and Python3 syntax", () => {
    const wrapper = buildOnstartScript(ONSTART_OPTS);
    expect(wrapper.startsWith("#!/bin/bash\n")).toBe(true);
    expect(wrapper).toContain("base64 -d | gunzip > /usr/local/bin/vast-personal-onstart.sh");
    expect(wrapper.length).toBeLessThan(12288);

    const script = buildOnstartInnerScript(ONSTART_OPTS);
    expect(script).toContain("if ! command -v tailscale");
    expect(script).toContain("if ! command -v sunshine");
    expect(script).toContain("restic cat config");
    expect(script).toContain("restic init");
    expect(script).toContain("restic restore latest --host vast-vm --target /");
    expect(script).toContain("systemctl stop sddm");
    expect(script).toContain("systemctl start sddm");
    expect(script.indexOf("systemctl stop sddm")).toBeLessThan(
      script.indexOf("restic restore latest --host vast-vm --target /"),
    );
    expect(script.indexOf("restic restore latest --host vast-vm --target /")).toBeLessThan(
      script.indexOf("systemctl start sddm"),
    );
    expect(script).toContain("$VM_HOME/.config/restic");
    expect(script).not.toContain("$VM_HOME/.local/share/kscreen\n");
    expect(script.indexOf("systemctl enable --now vast-personal-sync.timer")).toBeGreaterThan(
      script.indexOf('touch "$DISK_RESTORED_FLAG"'),
    );
    expect(script).toContain("OnUnitInactiveSec=300s");
    expect(script).toContain('if [ -f "$DISK_RESTORED_FLAG" ]; then');
    expect(script.indexOf('touch "$DISK_RESTORED_FLAG"')).toBeGreaterThan(
      script.indexOf("restic restore latest --host vast-vm --target /"),
    );
    expect(script).toContain("nix-packages.txt");
    expect(script).toContain("nix-packages.saved");

    const dir = makeTempDir();
    const shFile = join(dir, "onstart.sh");
    writeFileSync(shFile, script, "utf8");
    const bashCheck = Bun.spawnSync(["bash", "-n", shFile]);
    expect(bashCheck.exitCode).toBe(0);

    const pyCheck = Bun.spawnSync(["python3", "-m", "py_compile", HELPER_PATH]);
    expect(pyCheck.exitCode).toBe(0);

    // Verify write_env_kv round-trips tricky characters through POSIX sh
    const kvFn = script.match(/write_env_kv\(\) \{[\s\S]*?\n\}/);
    expect(kvFn).toBeTruthy();
    const kvTest = Bun.spawnSync([
      "bash",
      "-c",
      `${kvFn![0]}\nout=$(write_env_kv TEST_PW "a'b\\"c\\$d!e=f g")\nsh -c "$out; printf '%s' \\"\\$TEST_PW\\""`,
    ]);
    expect(kvTest.exitCode).toBe(0);
    expect(kvTest.stdout.toString()).toBe("a'b\"c$d!e=f g");

    // Verify ERR trap does not abort on `|| CAT_RC=$?`
    const trapTest = Bun.spawnSync([
      "bash",
      "-c",
      `set -euo pipefail\ntrap 'echo TRAP_FIRED; exit 99' ERR\nRC=0\nOUT=$(bash -c 'echo boom >&2; exit 10' 2>&1) || RC=$?\nprintf '%s:%s' "$RC" "$OUT"`,
    ]);
    expect(trapTest.exitCode).toBe(0);
    expect(trapTest.stdout.toString()).toBe("10:boom");

    // Verify kscreen display parser defaults to 1920x1080@60 and reads saved KDE resolution
    const kscMatch = script.match(/<<'KSCEOF' \|\| echo "1920 1080 60"\n([\s\S]*?)\nKSCEOF/);
    expect(kscMatch).toBeTruthy();
    const kscPy = join(dir, "ksc.py");
    writeFileSync(kscPy, kscMatch![1]!, "utf8");
    const emptyKsc = Bun.spawnSync(["python3", kscPy, join(dir, "missing-kscreen")]);
    expect(emptyKsc.exitCode).toBe(0);
    expect(emptyKsc.stdout.toString().trim()).toBe("1920 1080 60");

    const kscDir = join(dir, "kscreen");
    Bun.spawnSync(["mkdir", "-p", kscDir]);
    writeFileSync(
      join(kscDir, "abc123"),
      JSON.stringify([
        { enabled: true, mode: { refresh: 120.0, size: { width: 2560, height: 1440 } } },
      ]),
      "utf8",
    );
    const savedKsc = Bun.spawnSync(["python3", kscPy, kscDir]);
    expect(savedKsc.exitCode).toBe(0);
    expect(savedKsc.stdout.toString().trim()).toBe("2560 1440 120");
  });
});

describe("VM helper download in onstart", () => {
  test("downloads, verifies the hash, reuses a valid copy, and fails loudly on mismatch", async () => {
    const dir = makeTempDir();
    const script = buildOnstartInnerScript(ONSTART_OPTS);
    const block = script.match(/HELPER=\/usr\/local\/bin\/vast-personal-vm\n[\s\S]*?\n  mv "\$HELPER\.tmp" "\$HELPER"\nfi/);
    expect(block).toBeTruthy();
    const helperBody = readFileSync(HELPER_PATH, "utf8");
    let serve = helperBody;
    let hits = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        hits++;
        return new Response(serve);
      },
    });
    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    // Async spawn: spawnSync would block the event loop serving the download.
    const run = () =>
      Bun.spawn(
        [
          "bash",
          "-c",
          `set -euo pipefail\nSTAGE_FILE=${dir}/stage\n${block![0]
            .replaceAll("/usr/local/bin", binDir)
            .replace(ONSTART_OPTS.helperUrl, `http://127.0.0.1:${server.port}/helper`)}`,
        ],
        { stdout: "ignore", stderr: "ignore" },
      ).exited;
    try {
      expect(await run()).toBe(0);
      expect(readFileSync(join(binDir, "vast-personal-vm"), "utf8")).toBe(helperBody);
      expect(hits).toBe(1);

      // Reboot after the presigned URL expired: a valid on-disk copy means no download at all.
      serve = "expired";
      expect(await run()).toBe(0);
      expect(hits).toBe(1);

      rmSync(join(binDir, "vast-personal-vm"));
      serve = helperBody + "\n# tampered";
      expect(await run()).toBe(1);
      expect(readFileSync(join(dir, "stage"), "utf8")).toContain("error:VM helper download failed or hash mismatch");
      expect(existsSync(join(binDir, "vast-personal-vm"))).toBe(false);
      expect(existsSync(join(binDir, "vast-personal-vm.tmp"))).toBe(false);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("rejects helper URLs that could break out of shell quoting", () => {
    expect(() => buildOnstartInnerScript({ ...ONSTART_OPTS, helperUrl: "https://x/'; rm -rf / #" })).toThrow();
    expect(() => buildOnstartInnerScript({ ...ONSTART_OPTS, helperUrl: "http://plain.example" })).toThrow();
  });

  test("parseS3Repository extracts endpoint and bucket", () => {
    expect(parseS3Repository("s3:https://acct.r2.cloudflarestorage.com/my-bucket")).toEqual({
      endpoint: "https://acct.r2.cloudflarestorage.com",
      bucket: "my-bucket",
    });
    expect(parseS3Repository("s3:https://s3.example.com/b/restic/prefix").bucket).toBe("b");
    expect(() => parseS3Repository("rest:https://host/")).toThrow();
    expect(() => parseS3Repository("s3:https://endpoint-only.example.com")).toThrow();
  });
});

describe("VM HTTP agent client & Vast helpers", () => {
  test("authenticates with Bearer token and parses /status & /backup", async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        if (req.headers.get("authorization") !== "Bearer secret-tok") {
          return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
        }
        const url = new URL(req.url);
        if (url.pathname === "/status" && req.method === "GET") {
          return Response.json({ stage: "nix_sync", error: null, sunshine_ready: false });
        }
        if (url.pathname === "/backup" && req.method === "POST") {
          return Response.json({ ok: true, exit_code: 0, output: "snapshot abc123 saved" });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const client = new VmAgentClient("127.0.0.1", server.port!, "secret-tok");
      const status = await client.getStatus();
      expect(status).toEqual({ stage: "nix_sync", error: null, sunshine_ready: false });

      const backup = await client.runBackup();
      expect(backup.ok).toBe(true);
      expect(backup.exit_code).toBe(0);

      const badClient = new VmAgentClient("127.0.0.1", server.port!, "wrong");
      await expect(badClient.getStatus()).rejects.toThrow("401");
    } finally {
      server.stop(true);
    }

    expect(costPerTb(0.005)).toBe(5);
  });

  test("VastClient.listInstances uses /api/v1/instances/", async () => {
    const origFetch = globalThis.fetch;
    let calledUrl = "";
    globalThis.fetch = (async (input: string | URL | Request) => {
      calledUrl = String(input);
      return Response.json({ success: true, instances: [] });
    }) as typeof fetch;
    try {
      const client = new VastClient("test-key");
      const list = await client.listInstances();
      expect(list).toEqual([]);
      expect(calledUrl).toBe("https://console.vast.ai/api/v1/instances/");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("expandGeolocationFilter expands continents and overrides overlapping country codes", () => {
    const euLower = expandGeolocationFilter("eu");
    const euUpper = expandGeolocationFilter("EU");
    expect(euLower).toEqual(euUpper);
    expect(euUpper).toContain("FR");
    expect(euUpper).toContain("DE");
    expect(euUpper).toContain("IT");
    expect(euUpper).toContain("GB");
    expect(euUpper).toContain("SE");
    expect(euUpper).not.toContain("EU");

    // NA overrides Namibia, SA overrides Saudi Arabia, AS overrides American Samoa, AF overrides Afghanistan
    const na = expandGeolocationFilter("na");
    expect(na).toContain("US");
    expect(na).toContain("CA");
    expect(na).not.toContain("NA");

    const sa = expandGeolocationFilter("SA");
    expect(sa).toContain("BR");
    expect(sa).toContain("AR");
    expect(sa).not.toContain("SA");

    // Mixed continent + country codes deduplicate cleanly
    const mixed = expandGeolocationFilter("eu, US, fr");
    expect(mixed).toContain("US");
    expect(mixed).toContain("FR");
    expect(mixed.filter((c) => c === "FR").length).toBe(1);

    // Regular country codes pass through unchanged
    expect(expandGeolocationFilter("fr, es, it")).toEqual(["FR", "ES", "IT"]);
    expect(expandGeolocationFilter("   ")).toEqual([]);
  });
});

describe("session state transitions", () => {
  const cfg = () => loadConfig();
  const secrets = {
    VAST_API_KEY: "k",
    TS_AUTHKEY: "",
    AWS_ACCESS_KEY_ID: "a",
    AWS_SECRET_ACCESS_KEY: "s",
    RESTIC_REPOSITORY: "s3:https://example.com/b",
    RESTIC_PASSWORD: "p",
  };
  const baseState = {
    instance_id: 7,
    agent_token: "tok",
    started_at: "2026-01-01T00:00:00.000Z",
  };
  const offer = { id: 1, machine_id: 2, gpu_name: "X", dph_total: 0.1 } as unknown as VastOffer;

  function fakeVast(overrides: Partial<Record<keyof VastClient, unknown>>): VastClient {
    return {
      getInstance: async () => null,
      listInstances: async () => [],
      rentOffer: async () => {
        throw new Error("rentOffer must not be called");
      },
      destroyInstance: async () => {},
      getInstanceLogs: async () => null,
      ...overrides,
    } as unknown as VastClient;
  }

  test("provisionAndBoot keeps state and does not rent when Vast API errors", async () => {
    process.env.VAST_PERSONAL_CONFIG_DIR = makeTempDir();
    saveSessionState(baseState);
    const vast = fakeVast({
      getInstance: async () => {
        throw new Error("Vast API GET failed (502)");
      },
    });
    await expect(provisionAndBoot(vast, cfg(), secrets, offer, () => {})).rejects.toThrow("502");
    expect(loadSessionState()?.agent_token).toBe("tok");
  });

  test("inspectExistingSession propagates API errors instead of dropping the session", async () => {
    process.env.VAST_PERSONAL_CONFIG_DIR = makeTempDir();
    saveSessionState(baseState);
    const vast = fakeVast({
      getInstance: async () => {
        throw new Error("network down");
      },
    });
    await expect(inspectExistingSession(vast, cfg())).rejects.toThrow("network down");
    expect(loadSessionState()).not.toBeNull();
  });

  test("downActiveVm clears stale state when the instance is already gone", async () => {
    process.env.VAST_PERSONAL_CONFIG_DIR = makeTempDir();
    saveSessionState(baseState);
    let destroyed = false;
    const vast = fakeVast({
      destroyInstance: async () => {
        destroyed = true;
      },
    });
    const res = await downActiveVm(vast, cfg());
    expect(res).toEqual({ instanceId: 7, backedUp: false });
    expect(destroyed).toBe(false);
    expect(loadSessionState()).toBeNull();
  });

  test("downActiveVm refuses backup-destroy of a stopped VM but allows --force", async () => {
    process.env.VAST_PERSONAL_CONFIG_DIR = makeTempDir();
    saveSessionState(baseState);
    let destroyed = 0;
    const vast = fakeVast({
      getInstance: async () => ({ id: 7, actual_status: "exited", intended_status: "stopped" }),
      destroyInstance: async () => {
        destroyed++;
      },
    });
    await expect(downActiveVm(vast, cfg())).rejects.toThrow("is stopped");
    expect(destroyed).toBe(0);
    await downActiveVm(vast, cfg(), { force: true });
    expect(destroyed).toBe(1);
    expect(loadSessionState()).toBeNull();
  });

  test("waitForVmReady stops waiting on a stopped instance without destroying it", async () => {
    process.env.VAST_PERSONAL_CONFIG_DIR = makeTempDir();
    saveSessionState(baseState);
    let destroyed = false;
    const vast = fakeVast({
      getInstance: async () => ({ id: 7, actual_status: "created", intended_status: "stopped" }),
      destroyInstance: async () => {
        destroyed = true;
      },
    });
    await expect(waitForVmReady(vast, cfg(), secrets, baseState, () => {})).rejects.toThrow(
      "is stopped",
    );
    expect(destroyed).toBe(false);
    expect(loadSessionState()).not.toBeNull();
  });

  test("boot failure auto-destroys only never-provisioned VMs", async () => {
    process.env.VAST_PERSONAL_CONFIG_DIR = makeTempDir();
    const failing = { id: 7, actual_status: "offline", intended_status: "running" };

    saveSessionState({ ...baseState, provisioned: true });
    let destroyed = 0;
    const vast = fakeVast({
      getInstance: async () => failing,
      destroyInstance: async () => {
        destroyed++;
      },
    });
    await expect(
      waitForVmReady(vast, cfg(), secrets, loadSessionState()!, () => {}),
    ).rejects.toThrow("NOT destroyed");
    expect(destroyed).toBe(0);
    expect(loadSessionState()).not.toBeNull();

    saveSessionState(baseState);
    await expect(waitForVmReady(vast, cfg(), secrets, baseState, () => {})).rejects.toThrow(
      "was destroyed",
    );
    expect(destroyed).toBe(1);
    expect(loadSessionState()).toBeNull();
  });

  test("auto-destroy failure keeps state so the VM is not orphaned", async () => {
    process.env.VAST_PERSONAL_CONFIG_DIR = makeTempDir();
    saveSessionState(baseState);
    const vast = fakeVast({
      getInstance: async () => ({ id: 7, actual_status: "offline", intended_status: "running" }),
      destroyInstance: async () => {
        throw new Error("500");
      },
    });
    await expect(waitForVmReady(vast, cfg(), secrets, baseState, () => {})).rejects.toThrow(
      "auto-destroy FAILED",
    );
    expect(loadSessionState()?.instance_id).toBe(7);
  });

  test("a stale boot task never overwrites a newer session's state", async () => {
    process.env.VAST_PERSONAL_CONFIG_DIR = makeTempDir();
    saveSessionState({ ...baseState, instance_id: 99, agent_token: "newer" });
    const vast = fakeVast({
      getInstance: async () => ({ id: 7, actual_status: "offline", intended_status: "running" }),
    });
    await expect(waitForVmReady(vast, cfg(), secrets, baseState, () => {})).rejects.toThrow();
    expect(loadSessionState()?.agent_token).toBe("newer");
  });

  test("resumeStoppedVm tolerates the stale 'exited' status right after start", async () => {
    process.env.VAST_PERSONAL_CONFIG_DIR = makeTempDir();
    saveSessionState({ ...baseState, provisioned: true });
    const seq = [
      { id: 7, actual_status: "exited", intended_status: "running" },
      { id: 7, actual_status: "running", intended_status: "running" },
    ];
    let started = false;
    let destroyed = false;
    const vast = fakeVast({
      startInstance: async () => {
        started = true;
      },
      getInstance: async () => (seq.length > 1 ? seq.shift() : seq[0]),
      destroyInstance: async () => {
        destroyed = true;
      },
    });
    const ac = new AbortController();
    const stages: string[] = [];
    await expect(
      resumeStoppedVm(vast, cfg(), secrets, loadSessionState()!, (p) => {
        stages.push(p.stage);
        if (p.stage === "apt") ac.abort();
      }, ac.signal),
    ).rejects.toThrow("Cancelled");
    expect(started).toBe(true);
    expect(destroyed).toBe(false);
    expect(stages).toContain("apt");
  }, 20_000);

  test("listAccountInstances marks only the state.json instance as tracked, regardless of label", async () => {
    process.env.VAST_PERSONAL_CONFIG_DIR = makeTempDir();
    saveSessionState(baseState);
    const vast = fakeVast({
      listInstances: async () => [
        { id: 7, label: "vast-personal", actual_status: "running", dph_total: 0.3 },
        { id: 8, label: "vast-personal", actual_status: "exited", intended_status: "stopped", dph_total: 0.3, storage_total_cost: 0.004 },
        { id: 9, label: null, actual_status: "running", dph_total: 0.5 },
      ],
    });
    const items = await listAccountInstances(vast);
    expect(items.map((i) => [i.instance.id, i.tracked, i.burn.perHour, i.burn.kind])).toEqual([
      [7, true, 0.3, "compute"],
      [8, false, 0.004, "storage"],
      [9, false, 0.5, "compute"],
    ]);
  });

  test("destroyInstanceById backs up the tracked VM but destroys untracked ones directly", async () => {
    process.env.VAST_PERSONAL_CONFIG_DIR = makeTempDir();
    saveSessionState(baseState);
    const destroyed: number[] = [];
    const vast = fakeVast({
      getInstance: async (id: number) => ({ id, actual_status: "exited", intended_status: "stopped" }),
      destroyInstance: async (id: number) => {
        destroyed.push(id);
      },
    });
    // Tracked + stopped: goes through downActiveVm, which refuses because no backup is possible.
    await expect(destroyInstanceById(vast, cfg(), 7)).rejects.toThrow("is stopped");
    expect(destroyed).toEqual([]);

    const res = await destroyInstanceById(vast, cfg(), 42);
    expect(res).toEqual({ instanceId: 42, backedUp: false });
    expect(destroyed).toEqual([42]);
    expect(loadSessionState()?.instance_id).toBe(7);
  });

  test("resolveTargetOffer prefers recent machines within max $/hr, else cheapest", async () => {
    process.env.VAST_PERSONAL_CONFIG_DIR = makeTempDir();
    const o = (machine_id: number, dph_total: number, rentable = true) =>
      ({ id: machine_id * 10, machine_id, dph_total, rentable, disk_space: 500, gpu_name: "G", geolocation: "FR" }) as VastOffer;
    recordRecentMachine(o(1, 9));
    recordRecentMachine(o(2, 0.2));
    const c = { ...cfg(), filters: { ...cfg().filters, max_dph: 1 } };
    const vast = fakeVast({
      getOffersForMachines: async () => [o(1, 9), o(2, 0.2, false)],
      searchOffers: async () => [o(3, 0.1)],
    });
    // m:2 is the most recent but rented; m:1 is over max $/hr → cheapest search result.
    expect((await resolveTargetOffer(vast, c, {})).machine_id).toBe(3);
    // --recent ignores the price cap.
    expect((await resolveTargetOffer(vast, c, { recentOnly: true })).machine_id).toBe(1);
    expect((await resolveTargetOffer(vast, c, { auto: true })).machine_id).toBe(3);
  });
});

describe("recent machines", () => {
  test("records newest first, counts sessions, forgets, and caps the list", () => {
    process.env.VAST_PERSONAL_CONFIG_DIR = makeTempDir();
    const offer = (machine_id: number, dph_total = 0.1) =>
      ({ machine_id, dph_total, gpu_name: "RTX", geolocation: "FR" }) as VastOffer;
    recordRecentMachine(offer(1));
    recordRecentMachine(offer(2));
    recordRecentMachine(offer(1, 0.3));
    const list = loadRecentMachines();
    expect(list.map((m) => [m.machine_id, m.sessions, m.dph_total])).toEqual([
      [1, 2, 0.3],
      [2, 1, 0.1],
    ]);
    expect(forgetRecentMachine(1).map((m) => m.machine_id)).toEqual([2]);
    for (let i = 100; i < 130; i++) recordRecentMachine(offer(i));
    expect(loadRecentMachines()).toHaveLength(20);
  });

  test("old [[favorites]] in config.toml are imported once", () => {
    const dir = makeTempDir();
    process.env.VAST_PERSONAL_CONFIG_DIR = dir;
    writeFileSync(
      join(dir, "config.toml"),
      'hostname = "vast-gpu"\n\n[[favorites]]\nmachine_id = 152291\nlabel = "France RTX 5070"\n',
    );
    loadConfig();
    expect(loadRecentMachines().map((m) => [m.machine_id, m.gpu_name, m.last_used_at])).toEqual([
      [152291, "France RTX 5070", null],
    ]);
    forgetRecentMachine(152291);
    loadConfig();
    expect(loadRecentMachines()).toEqual([]);
  });
});

describe("billing", () => {
  const inst = (o: Record<string, unknown>) => ({ id: 1, dph_total: 0.4, storage_total_cost: 0.005, ...o }) as never;

  test("burn is compute while running/booting and storage only while stopped", () => {
    expect(currentBurn(inst({ actual_status: "running", intended_status: "running" }))).toEqual({ perHour: 0.4, kind: "compute" });
    expect(currentBurn(inst({ actual_status: "loading", intended_status: "running" }))).toEqual({ perHour: 0.4, kind: "compute" });
    expect(currentBurn(inst({ actual_status: "exited", intended_status: "stopped" }))).toEqual({ perHour: 0.005, kind: "storage" });
    expect(currentBurn(inst({ actual_status: "exited", intended_status: "stopped", storage_total_cost: null }))).toEqual({ perHour: 0, kind: "storage" });
  });

  test("billed spend, runway and summary", () => {
    const baseSession = { instance_id: 1, agent_token: "t", started_at: "2026-01-01T00:00:00Z" };
    expect(billedSpend({ ...baseSession, credit_at_start: 5 }, 4.25)).toBe(0.75);
    expect(billedSpend({ ...baseSession, credit_at_start: 5 }, 9)).toBeNull();
    expect(billedSpend(null, 4)).toBeNull();
    expect(runwayHours(3, 0)).toBeNull();
    expect(runwayHours(3, 0.5)).toBe(6);
    expect(runwayLevel(6)).toBe("ok");
    expect(runwayLevel(1)).toBe("low");
    expect(runwayLevel(0.2)).toBe("critical");
    expect(formatRunway(0.25)).toBe("≈ 15m left");
    expect(formatRate(0.0042)).toBe("$0.0042/hr");

    const m = moneySummary({
      burn: { perHour: 0.5, kind: "compute" },
      estimatedCost: 0.6,
      billedSpend: 0.55,
      credit: 1,
      othersBurn: 0.5,
    });
    expect(m.level).toBe("low");
    expect(moneyLine(m)).toBe("$0.50/hr now · session $0.55 billed (est. $0.60) · credit $1.00 ≈ 1.0h left");
    expect(moneyLine(moneySummary({ burn: null, estimatedCost: 0, billedSpend: null, credit: 3, othersBurn: 0 }))).toBe(
      "nothing billing · credit $3.00",
    );
  });
});

describe("sync view formatting", () => {
  test("parses restic nanosecond timestamps", () => {
    expect(parseResticTime("2026-11-23T08:12:04.123456789+00:00")).toBe(Date.UTC(2026, 10, 23, 8, 12, 4, 123));
    expect(parseResticTime("garbage")).toBeNull();
  });

  test("maps VM clock to local clock and describes runs", () => {
    expect(vmToLocalMs(1000, 1100, 50_000_000)).toBe(50_000_000 - 100_000);
    const row = runRow(
      { trigger: "timer", started_at: 990, finished_at: 1000, ok: true, data_added: 2048, files_new: 3, files_changed: 1, duration: 10, snapshot_id: "abcdef1234" },
      1100,
    );
    expect(row.ok).toBe(true);
    expect(row.detail).toBe("+2.0 KB · 3 new / 1 changed · 0m 10s · abcdef12");
    expect(runRow({ trigger: "manual", started_at: 1, ok: false, exit_code: 1, error: "boom" }, 2).detail).toBe("exit 1: boom");
  });

  test("next sync countdown", () => {
    const base = { enabled: true, healthy: true, interval_sec: 300, keep_last: 5, running: null, last_attempt: null, last_success: null, consecutive_failures: 0, snapshots: [] };
    expect(nextSyncText({ ...base, next_at: 1150 }, 1000)).toBe("next sync in 2m 30s");
    expect(nextSyncText({ ...base, next_at: 900 }, 1000)).toBe("next sync due now");
    expect(nextSyncText({ ...base, next_at: null, running: { trigger: "timer", started_at: 960 } }, 1000)).toBe("syncing now (timer, 0m 40s)");
    expect(nextSyncText({ ...base, enabled: false, next_at: null }, 1000)).toBe("sync starts after the initial restore");
  });
});

describe("doctor", () => {
  test("repoConfigKey points at restic's config object, honoring a prefix", () => {
    expect(repoConfigKey("s3:https://acct.r2.cloudflarestorage.com/bucket")).toBe("config");
    expect(repoConfigKey("s3:https://acct.r2.cloudflarestorage.com/bucket/some/prefix")).toBe("some/prefix/config");
  });
});

describe("VM helper (sync, status, HTTP agent)", () => {
  const FAKE_RESTIC = `#!/bin/bash
printf '%s|pw=%s|cache=%s\\n' "$*" "$RESTIC_PASSWORD" "$RESTIC_CACHE_DIR" >> "$FAKE_LOG"
case "$1" in
  backup)
    [ -n "\${FAKE_SLEEP:-}" ] && sleep "$FAKE_SLEEP"
    if [ -n "\${FAKE_FAIL:-}" ]; then
      echo '{"message_type":"exit_error","code":1,"message":"Fatal: repository unreachable"}' >&2
      exit 1
    fi
    echo '{"message_type":"summary","files_new":2,"files_changed":3,"data_added":2048,"data_added_packed":1024,"snapshot_id":"abc123ff00"}'
    ;;
  snapshots)
    echo '[{"short_id":"old00001","time":"2026-01-01T00:00:00Z"},{"short_id":"abc123ff","time":"2026-01-02T00:00:00Z"}]'
    ;;
esac
exit 0
`;

  function setup(restored = true) {
    const dir = makeTempDir();
    const home = join(dir, "home");
    mkdirSync(join(home, ".config/restic"), { recursive: true });
    const restic = join(dir, "restic");
    writeFileSync(restic, FAKE_RESTIC);
    chmodSync(restic, 0o755);
    const resticEnv = join(dir, "restic.env");
    writeFileSync(
      resticEnv,
      `RESTIC_REPOSITORY='s3:https://example.com/b'\nRESTIC_PASSWORD='a'\\''b"c$d e'\n`,
    );
    const state = join(dir, "state");
    mkdirSync(state);
    if (restored) writeFileSync(join(state, "disk-restored"), "");
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      FAKE_LOG: join(dir, "restic.log"),
      VAST_PERSONAL_STATE_DIR: state,
      VAST_PERSONAL_VM_HOME: home,
      VAST_PERSONAL_RESTIC_BIN: restic,
      VAST_PERSONAL_RESTIC_ENV: resticEnv,
      VAST_PERSONAL_RESTIC_CACHE: join(dir, "cache"),
      VAST_PERSONAL_STAGE_FILE: join(dir, "stage"),
      VAST_PERSONAL_ONSTART_LOG: join(dir, "onstart.log"),
      VAST_PERSONAL_AGENT_TOKEN: "tok",
      VAST_PERSONAL_TRUST_LOCALHOST: "0",
    };
    const run = (args: string[], extra: Record<string, string> = {}) => {
      const p = Bun.spawnSync(["python3", HELPER_PATH, ...args], { env: { ...env, ...extra } });
      return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
    };
    const resticCalls = () =>
      existsSync(env.FAKE_LOG!) ? readFileSync(env.FAKE_LOG!, "utf8").trim().split("\n") : [];
    const status = () => JSON.parse(run(["status", "--json"]).out);
    return { dir, env, run, resticCalls, status };
  }

  test("refuses to sync before the initial restore", () => {
    const h = setup(false);
    expect(h.run(["sync"]).code).toBe(1);
    expect(h.run(["sync", "--scheduled"]).code).toBe(0);
    expect(h.resticCalls()).toEqual([]);
    expect(h.status().sync.enabled).toBe(false);
  });

  test("backs up, keeps the last 5, prunes at most hourly, and records status", () => {
    const h = setup();
    const first = h.run(["sync", "--scheduled"]);
    expect(first.code).toBe(0);
    expect(first.out).toContain("snapshot abc123ff");
    const calls = h.resticCalls();
    expect(calls.map((c) => c.split(/[ |]/)[0])).toEqual(["unlock", "backup", "forget", "prune", "snapshots"]);
    expect(calls[1]).toContain("--host vast-vm");
    expect(calls[1]).toContain(`|pw=a'b"c$d e|`);
    expect(calls[2]).toContain(
      "forget --host vast-vm --keep-last 5 --keep-within-hourly 12h --keep-within-daily 7d",
    );

    const st = h.status();
    expect(st.sync.last_success.snapshot_id).toBe("abc123ff00");
    expect(st.sync.last_success.data_added).toBe(1024);
    expect(st.sync.last_success.trigger).toBe("scheduled");
    expect(st.sync.consecutive_failures).toBe(0);
    expect(st.sync.healthy).toBe(true);
    expect(st.sync.running).toBeNull();
    expect(st.sync.snapshots[0].id).toBe("abc123ff");

    expect(h.run(["sync"]).code).toBe(0);
    expect(h.resticCalls().filter((c) => c.startsWith("prune")).length).toBe(1);
  });

  test("a failed backup is recorded, skips retention, and keeps the last success", () => {
    const h = setup();
    h.run(["sync"]);
    const before = h.resticCalls().length;
    const failed = h.run(["sync", "--scheduled"], { FAKE_FAIL: "1" });
    expect(failed.code).toBe(1);
    expect(failed.out).toContain("repository unreachable");
    const newCalls = h.resticCalls().slice(before).map((c) => c.split(/[ |]/)[0]);
    expect(newCalls).toEqual(["unlock", "backup"]);
    const st = h.status();
    expect(st.sync.consecutive_failures).toBe(1);
    expect(st.sync.last_attempt.ok).toBe(false);
    expect(st.sync.last_success.snapshot_id).toBe("abc123ff00");
    expect(st.sync.history.length).toBe(2);
  });

  test("overlapping scheduled syncs skip instead of running concurrently", async () => {
    const h = setup();
    const slow = Bun.spawn(["python3", HELPER_PATH, "sync"], {
      env: { ...h.env, FAKE_SLEEP: "2" },
      stdout: "ignore",
      stderr: "ignore",
    });
    for (let i = 0; i < 50 && !h.status().sync.running; i++) await Bun.sleep(100);
    expect(h.status().sync.running.trigger).toBe("cli");
    const skipped = h.run(["sync", "--scheduled"]);
    expect(skipped.code).toBe(0);
    expect(skipped.out).toContain("already in progress");
    expect(await slow.exited).toBe(0);
    expect(h.resticCalls().filter((c) => c.startsWith("backup")).length).toBe(1);
  });

  test("HTTP agent: token auth, cookie handoff, status page, and /backup", async () => {
    const h = setup();
    const port = 20000 + Math.floor(Math.random() * 20000);
    const server = Bun.spawn(["python3", HELPER_PATH, "serve"], {
      env: { ...h.env, VAST_PERSONAL_AGENT_PORT: String(port) },
      stdout: "ignore",
      stderr: "ignore",
    });
    const base = `http://127.0.0.1:${port}`;
    try {
      for (let i = 0; i < 50; i++) {
        if (await fetch(`${base}/status`).then(() => true, () => false)) break;
        await Bun.sleep(100);
      }
      expect((await fetch(`${base}/status`)).status).toBe(401);
      const auth = { Authorization: "Bearer tok" };
      const st = await (await fetch(`${base}/status`, { headers: auth })).json();
      expect(st.stage).toBe("booting");
      expect(st.sync.enabled).toBe(true);

      expect((await fetch(`${base}/?token=nope`, { redirect: "manual" })).status).toBe(401);
      const handoff = await fetch(`${base}/?token=tok`, { redirect: "manual" });
      expect(handoff.status).toBe(303);
      const cookie = handoff.headers.get("set-cookie")!.split(";")[0]!;
      expect(cookie).toBe("vp_token=tok");
      const page = await fetch(`${base}/`, { headers: { Cookie: cookie } });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("Sync now");

      const backup = await fetch(`${base}/backup`, { method: "POST", headers: auth });
      expect(backup.status).toBe(200);
      const res = await backup.json();
      expect(res.ok).toBe(true);
      expect(res.exit_code).toBe(0);
      expect(h.status().sync.last_success.trigger).toBe("manual");
    } finally {
      server.kill();
    }
  });
});

describe("search near misses", () => {
  const f = { country: "FR", gpu: "", min_disk: 80, verified: true, max_dph: 0.3, max_down_tb: 10, max_up_tb: 10 };
  const offer = (o: Partial<VastOffer>) =>
    ({ id: 1, dph_total: 0.25, disk_space: 100, inet_down_cost: 0.005, inet_up_cost: 0.005, verified: true, ...o, machine_id: o.machine_id ?? o.id ?? 1 }) as VastOffer;

  test("relaxed filters widen numeric targets only", () => {
    const r = relaxedFilters(f);
    expect(r.max_dph).toBeCloseTo(0.42);
    expect(r.min_disk).toBe(48);
    expect(r.max_down_tb).toBe(15);
    expect(r.verified).toBe(true);
    expect(r.country).toBe("FR");
  });

  test("keeps matches and single misses, one row per machine", () => {
    const ranked = classifyOffers(
      [
        offer({ id: 1 }),
        offer({ id: 2, dph_total: 0.4 }),
        offer({ id: 3, disk_space: 50 }),
        offer({ id: 5, inet_up_cost: 0.014 }),
        offer({ id: 6, dph_total: 0.4, disk_space: 50 }),
      ],
      f,
    );
    expect(ranked.map((r) => [r.offer.id, r.misses])).toEqual([
      [1, []],
      [2, ["price"]],
      [3, ["disk"]],
      [5, ["up"]],
    ]);
    expect(missedTargets(offer({ dph_total: 0.3 }), f)).toEqual([]);
    expect(netSpeed(offer({ inet_down: 900, inet_up: 100 }))).toBe(500);
    // Same machine under different offer ids: the matching (then cheaper) entry wins.
    const dedup = classifyOffers(
      [
        offer({ id: 11, machine_id: 7, dph_total: 0.32 }),
        offer({ id: 10, machine_id: 7, dph_total: 0.29 }),
        offer({ id: 12, machine_id: 8, dph_total: 0.35 }),
        offer({ id: 13, machine_id: 8, dph_total: 0.31 }),
      ],
      f,
    );
    expect(dedup.map((r) => [r.offer.machine_id, r.offer.id])).toEqual([[7, 10], [8, 13]]);
  });
});

describe("local tailscale state", () => {

  function fakeTailscale(stdout: string, stderr: string, code: number): string {
    const dir = mkdtempSync(join(tmpdir(), "vast-personal-ts-"));
    const bin = join(dir, "tailscale");
    writeFileSync(bin, `#!/bin/sh\ncat <<'X'\n${stdout}\nX\necho '${stderr}' >&2\nexit ${code}\n`);
    chmodSync(bin, 0o755);
    return bin;
  }
  const peer = { HostName: "vast-vm", TailscaleIPs: ["100.101.1.2"], Online: true, CurAddr: "1.2.3.4:41641" };

  test("running daemon returns matching peers", async () => {
    const bin = fakeTailscale(JSON.stringify({ BackendState: "Running", Peer: { a: peer } }), "", 0);
    const snap = await getTailscaleSnapshot("vast-vm", bin);
    expect(snap.local.ok).toBe(true);
    expect(snap.peers.map((p) => p.ip)).toEqual(["100.101.1.2"]);
  });

  test("stopped daemon reports a problem and hides stale peers", async () => {
    const bin = fakeTailscale(JSON.stringify({ BackendState: "Stopped", Peer: { a: peer } }), "", 1);
    const snap = await getTailscaleSnapshot("vast-vm", bin);
    expect(snap.local).toMatchObject({ ok: false, state: "Stopped" });
    expect(snap.local.problem).toContain("turned off");
    expect(snap.peers).toEqual([]);
  });

  test("closed app (daemon unreachable) is detected", async () => {
    const bin = fakeTailscale("", "failed to connect to local Tailscale service", 1);
    const snap = await getTailscaleSnapshot("vast-vm", bin);
    expect(snap.local).toMatchObject({ ok: false, state: "not running" });
    expect(snap.local.problem).toContain("open the Tailscale app");
    expect(snap.local.problem).toContain("failed to connect");
  });

  test("missing binary", async () => {
    const snap = await getTailscaleSnapshot("vast-vm", "/nonexistent/tailscale");
    expect(snap.local.state).toBe("not installed");
  });

  test("logged out", () => {
    expect(describeLocalTailscale("NeedsLogin").problem).toContain("logged out");
  });

  test("requireLocalTailscale blocks only when an auth key is configured", async () => {
    const bin = fakeTailscale("", "failed to connect", 1);
    const c = { paths: { tailscale: bin } } as never;
    await expect(requireLocalTailscale(c, { TS_AUTHKEY: "tskey" } as never)).rejects.toThrow("Nothing was rented");
    await requireLocalTailscale(c, { TS_AUTHKEY: "" } as never);
  });

  test("isTailnetHost", () => {
    const c = { hostname: "vast-vm" } as never;
    expect(isTailnetHost("100.101.1.2", c)).toBe(true);
    expect(isTailnetHost("100.12.1.2", c)).toBe(false);
    expect(isTailnetHost("vast-vm", c)).toBe(true);
    expect(isTailnetHost("vast-vm.tail1234.ts.net", c)).toBe(true);
    expect(isTailnetHost("85.12.3.4", c)).toBe(false);
  });
});

describe("Nix package list", () => {
  test("is saved from the profile, and never shrinks before the restore succeeded", () => {
    const home = makeTempDir();
    const state = makeTempDir();
    const saved = join(home, ".local/state/vast-personal/nix-packages.saved");
    const save = () => {
      const run = Bun.spawnSync(
        ["python3", "-c", "import sys; sys.path.insert(0, sys.argv[1]); import vm_helper; vm_helper.save_nix_packages()", dirname(HELPER_PATH)],
        { env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", VAST_PERSONAL_VM_HOME: home, VAST_PERSONAL_STATE_DIR: state } },
      );
      expect(run.exitCode).toBe(0);
    };
    const profile = (...names: string[]) => {
      mkdirSync(join(home, ".nix-profile"), { recursive: true });
      const elements = Object.fromEntries(names.map((n) => [n, { originalUrl: "flake:nixpkgs", attrPath: n }]));
      writeFileSync(join(home, ".nix-profile/manifest.json"), JSON.stringify({ elements }));
    };
    const list = () => readFileSync(saved, "utf8");

    profile("gh", "zsh");
    save();
    expect(list()).toBe("flake:nixpkgs#gh\nflake:nixpkgs#zsh\n");

    profile("bun");
    save();
    expect(list()).toBe("flake:nixpkgs#bun\nflake:nixpkgs#gh\nflake:nixpkgs#zsh\n");

    writeFileSync(join(state, "nix-restored"), "");
    save();
    expect(list()).toBe("flake:nixpkgs#bun\n");

    rmSync(join(home, ".nix-profile"), { recursive: true });
    save();
    expect(list()).toBe("flake:nixpkgs#bun\n");
  });
});
