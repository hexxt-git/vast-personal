import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VmAgentClient } from "../src/api/agent.ts";
import { costPerTb, expandGeolocationFilter, VastClient } from "../src/api/vast.ts";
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
import { buildOnstartInnerScript, buildOnstartScript } from "../src/scripts/onstart.ts";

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

describe("onstart script & embedded Python agent", () => {
  test("generates single-line POSIX wrapper + valid bash and Python3 syntax", () => {
    const wrapper = buildOnstartScript({ hostname: "vast-gpu", agentPort: 47999 });
    expect(wrapper.startsWith("#!/bin/bash\n")).toBe(true);
    expect(wrapper).toContain("base64 -d | gunzip > /usr/local/bin/vast-personal-onstart.sh");
    expect(wrapper.length).toBeLessThan(12288);

    const script = buildOnstartInnerScript({ hostname: "vast-gpu", agentPort: 47999 });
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
    expect(script).toContain("/tmp/vast-personal-restored");
    expect(script).toContain("nix-packages.txt");

    const dir = makeTempDir();
    const shFile = join(dir, "onstart.sh");
    writeFileSync(shFile, script, "utf8");
    const bashCheck = Bun.spawnSync(["bash", "-n", shFile]);
    expect(bashCheck.exitCode).toBe(0);

    const pyMatch = script.match(/cat <<'PYEOF' > \/usr\/local\/bin\/vast-personal-agent\.py\n([\s\S]*?)\nPYEOF/);
    expect(pyMatch).toBeTruthy();
    const pyFile = join(dir, "agent.py");
    writeFileSync(pyFile, pyMatch![1]!, "utf8");
    const pyCheck = Bun.spawnSync(["python3", "-m", "py_compile", pyFile]);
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
