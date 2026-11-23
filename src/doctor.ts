import { existsSync } from "node:fs";
import { S3Client } from "bun";
import { parseS3Repository } from "./api/assets.ts";
import { describeLocalTailscale } from "./api/tailscale.ts";
import type { VastClient } from "./api/vast.ts";
import { formatRate, formatRunway, runwayHours, totalBurn } from "./billing.ts";
import type { Config, Secrets } from "./config/schema.ts";
import { configPaths, loadSessionState } from "./config/store.ts";
import { listAccountInstances } from "./lifecycle.ts";
import { resolveMoonlight, resolveTailscale } from "./platform.ts";

export type CheckLevel = "ok" | "warn" | "fail";

export interface Check {
  name: string;
  level: CheckLevel;
  detail: string;
  hint?: string;
}

async function runCmd(cmd: string[], timeoutMs = 5000): Promise<{ code: number; out: string }> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    return { code, out: out || err };
  } catch (e) {
    return { code: -1, out: e instanceof Error ? e.message : String(e) };
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Read-only health checks of everything a session depends on. Never rents, writes or deletes. */
export async function runDoctor(vast: VastClient, cfg: Config, secrets: Secrets): Promise<Check[]> {
  const checks: Check[] = [];

  const [account, instances] = await Promise.all([
    vast.getAccount().then(
      (a) => ({ ok: true as const, a }),
      (e) => ({ ok: false as const, e }),
    ),
    listAccountInstances(vast).then(
      (l) => ({ ok: true as const, l }),
      (e) => ({ ok: false as const, e }),
    ),
  ]);

  if (!account.ok) {
    checks.push({ name: "Vast API key", level: "fail", detail: errText(account.e), hint: "Check VAST_API_KEY (vast-personal init)." });
  } else {
    checks.push({ name: "Vast API key", level: "ok", detail: "authenticated" });
    const burn = instances.ok ? totalBurn(instances.l.map((i) => i.instance)) : 0;
    const credit = account.a.credit;
    checks.push({
      name: "Vast credit",
      level: credit <= 0 ? "fail" : credit < 1 ? "warn" : "ok",
      detail: `$${credit.toFixed(2)} · burning ${formatRate(burn)} · ${formatRunway(runwayHours(credit, burn))}`,
      hint: credit < 1 ? "Top up at https://cloud.vast.ai/billing/ before renting." : undefined,
    });
  }

  const state = loadSessionState();
  if (!instances.ok) {
    checks.push({ name: "Instances", level: "fail", detail: errText(instances.e) });
  } else {
    const untracked = instances.l.filter((i) => !i.tracked);
    checks.push({
      name: "Instances",
      level: untracked.length ? "warn" : "ok",
      detail: instances.l.length
        ? instances.l
            .map((i) => `#${i.instance.id} ${i.instance.actual_status ?? "?"} ${formatRate(i.burn.perHour)}${i.tracked ? "" : " UNTRACKED"}`)
            .join(", ")
        : "none (nothing billing)",
      hint: untracked.length
        ? "Untracked instances bill but this Mac has no agent token for them: `vast-personal destroy <id>` or `stop <id>`."
        : undefined,
    });
    if (state && !instances.l.some((i) => i.instance.id === state.instance_id)) {
      checks.push({
        name: "Local session",
        level: "warn",
        detail: `state.json points at #${state.instance_id}, which is not on the account`,
        hint: "Harmless; it is cleared on the next status/up/down.",
      });
    } else {
      checks.push({
        name: "Local session",
        level: "ok",
        detail: state ? `tracking #${state.instance_id} (${configPaths().stateFile})` : "no active session",
      });
    }
  }

  const tsBin = resolveTailscale(cfg.paths.tailscale);
  const ts = await runCmd([tsBin, "status", "--json"]);
  if (ts.code === -1 || (!existsSync(tsBin) && !Bun.which(tsBin))) {
    checks.push({ name: "Tailscale", level: "fail", detail: `not found (${tsBin})`, hint: "Install Tailscale or set paths.tailscale in config.toml." });
  } else {
    let backend = "unknown";
    try {
      backend = (JSON.parse(ts.out) as { BackendState?: string }).BackendState ?? "unknown";
    } catch {
      backend = ts.out.trim().split("\n")[0]?.slice(0, 80) || "unknown";
    }
    checks.push({
      name: "Tailscale",
      level: backend === "Running" ? "ok" : "warn",
      detail: `${tsBin} · ${backend}`,
      hint: describeLocalTailscale(backend).problem ?? undefined,
    });
  }
  checks.push(
    secrets.TS_AUTHKEY
      ? { name: "TS_AUTHKEY", level: "ok", detail: "set" }
      : { name: "TS_AUTHKEY", level: "fail", detail: "empty", hint: "The VM cannot join your tailnet without it." },
  );

  const ml = resolveMoonlight(cfg.paths.moonlight);
  const mlFound = existsSync(ml.bin) || Boolean(Bun.which(ml.bin));
  checks.push({
    name: "Moonlight",
    level: mlFound ? "ok" : "fail",
    detail: [ml.bin, ...ml.prefixArgs].join(" "),
    hint: mlFound ? undefined : "Install Moonlight or set paths.moonlight in config.toml.",
  });

  try {
    const { endpoint, bucket } = parseS3Repository(secrets.RESTIC_REPOSITORY);
    const client = new S3Client({
      accessKeyId: secrets.AWS_ACCESS_KEY_ID,
      secretAccessKey: secrets.AWS_SECRET_ACCESS_KEY,
      endpoint,
      bucket,
      region: "auto",
    });
    // A HEAD on the repo's config object proves the credentials and that the restic repo exists.
    const initialized = await client.file(repoConfigKey(secrets.RESTIC_REPOSITORY)).exists();
    checks.push({
      name: "R2 / restic repo",
      level: initialized ? "ok" : "warn",
      detail: `${endpoint.replace(/^https?:\/\//, "")}/${bucket} · ${initialized ? "repository found" : "no repository yet"}`,
      hint: initialized ? undefined : "The first VM boot initializes it (restic init).",
    });
  } catch (e) {
    checks.push({
      name: "R2 / restic repo",
      level: "fail",
      detail: errText(e),
      hint: "Check RESTIC_REPOSITORY and the AWS_* keys (needs Object Read & Write).",
    });
  }

  return checks;
}

/** Object key of restic's `config` file for an `s3:https://endpoint/bucket[/prefix]` repo. */
export function repoConfigKey(repo: string): string {
  const raw = repo.trim().replace(/^s3:/i, "");
  const parts = new URL(raw).pathname.split("/").filter(Boolean).slice(1);
  return [...parts, "config"].join("/");
}
