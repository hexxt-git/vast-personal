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
import { join } from "node:path";
import { VmAgentClient } from "../src/api/agent.ts";
import { parseS3Repository } from "../src/api/assets.ts";
import {
  costPerTb,
  expandGeolocationFilter,
  VastClient,
  type VastOffer,
} from "../src/api/vast.ts";
import {
  downActiveVm,
  inspectExistingSession,
  provisionAndBoot,
  resumeStoppedVm,
  waitForVmReady,
} from "../src/lifecycle.ts";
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

    saveConfig({
      ...defaults,
      favorites: [{ machine_id: 152291, label: "France RTX 5070" }],
      paths: { moonlight: "/custom/moonlight" },
    });
    const reloaded = loadConfig();
    expect(reloaded.favorites).toEqual([{ machine_id: 152291, label: "France RTX 5070" }]);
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
