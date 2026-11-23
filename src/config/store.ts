import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "../platform.ts";
import { migrateFavorites } from "./recents.ts";
import {
  ConfigSchema,
  SecretsSchema,
  SessionStateSchema,
  type Config,
  type Secrets,
  type SessionState,
} from "./schema.ts";

export function configPaths() {
  const dir = getConfigDir();
  return {
    dir,
    configFile: join(dir, "config.toml"),
    envFile: join(dir, ".env"),
    stateFile: join(dir, "state.json"),
    logFile: join(dir, "debug.log"),
  };
}

export function debugLog(event: string, data?: Record<string, unknown>): void {
  try {
    ensureConfigDir();
    const entry = { ts: new Date().toISOString(), event, ...(data ?? {}) };
    appendFileSync(configPaths().logFile, JSON.stringify(entry) + "\n", "utf8");
  } catch {
    // Never break execution over logging
  }
}

function ensureConfigDir(): string {
  const { dir } = configPaths();
  mkdirSync(dir, { recursive: true });
  return dir;
}

function setRestrictedPerms(path: string): void {
  if (process.platform !== "win32") {
    chmodSync(path, 0o600);
  }
}

function writeAtomic(path: string, content: string, restricted = false): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, "utf8");
  if (restricted) setRestrictedPerms(tmp);
  renameSync(tmp, path);
}

function tomlString(v: string): string {
  return JSON.stringify(v);
}

function serializeConfigToml(cfg: Config): string {
  const lines: string[] = [
    `template_hash_id = ${tomlString(cfg.template_hash_id)}`,
    `hostname = ${tomlString(cfg.hostname)}`,
  ];
  if (cfg.host_override) lines.push(`host_override = ${tomlString(cfg.host_override)}`);
  lines.push(
    `agent_port = ${cfg.agent_port}`,
    `disk_gb = ${cfg.disk_gb}`,
    `teardown_seconds = ${cfg.teardown_seconds}`,
    "",
    "[paths]",
  );
  if (cfg.paths.moonlight) lines.push(`moonlight = ${tomlString(cfg.paths.moonlight)}`);
  if (cfg.paths.tailscale) lines.push(`tailscale = ${tomlString(cfg.paths.tailscale)}`);
  lines.push(
    "",
    "[filters]",
    `country = ${tomlString(cfg.filters.country)}`,
    `gpu = ${tomlString(cfg.filters.gpu)}`,
    `min_disk = ${cfg.filters.min_disk}`,
    `verified = ${cfg.filters.verified}`,
    `max_dph = ${cfg.filters.max_dph}`,
    `max_down_tb = ${cfg.filters.max_down_tb}`,
    `max_up_tb = ${cfg.filters.max_up_tb}`,
  );
  return lines.join("\n") + "\n";
}

export function loadConfig(): Config {
  const { configFile } = configPaths();
  if (!existsSync(configFile)) {
    return ConfigSchema.parse({});
  }
  const raw = readFileSync(configFile, "utf8");
  const parsed = Bun.TOML.parse(raw) as { favorites?: unknown };
  if (Array.isArray(parsed.favorites)) {
    migrateFavorites(
      parsed.favorites.filter(
        (f): f is { machine_id: number; label?: string } =>
          typeof f === "object" && f !== null && Number.isInteger((f as { machine_id?: unknown }).machine_id),
      ),
    );
  }
  return ConfigSchema.parse(parsed);
}

export function saveConfig(cfg: Config): void {
  ensureConfigDir();
  const valid = ConfigSchema.parse(cfg);
  writeAtomic(configPaths().configFile, serializeConfigToml(valid));
}

function parseDotEnv(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function normalizeResticRepository(repo: string): string {
  const trimmed = repo.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return `s3:${trimmed}`;
  }
  return trimmed;
}

export function loadSecrets(): Secrets {
  const { envFile } = configPaths();
  const fromFile = existsSync(envFile) ? parseDotEnv(readFileSync(envFile, "utf8")) : {};
  const merged = {
    VAST_API_KEY: process.env.VAST_API_KEY ?? fromFile.VAST_API_KEY ?? "",
    TS_AUTHKEY: process.env.TS_AUTHKEY ?? fromFile.TS_AUTHKEY ?? "",
    AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID ?? fromFile.AWS_ACCESS_KEY_ID ?? "",
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY ?? fromFile.AWS_SECRET_ACCESS_KEY ?? "",
    RESTIC_REPOSITORY: normalizeResticRepository(
      process.env.RESTIC_REPOSITORY ?? fromFile.RESTIC_REPOSITORY ?? "",
    ),
    RESTIC_PASSWORD: process.env.RESTIC_PASSWORD ?? fromFile.RESTIC_PASSWORD ?? "",
  };
  const result = SecretsSchema.safeParse(merged);
  if (!result.success) {
    const missing = result.error.issues.map((i) => i.path.join(".")).join(", ");
    throw new Error(`Missing secrets (${missing}). Run "vast-personal init" first.`);
  }
  return result.data;
}

export function hasSecretsFile(): boolean {
  return existsSync(configPaths().envFile);
}

export function saveSecrets(secrets: Secrets): void {
  ensureConfigDir();
  const valid = SecretsSchema.parse({
    ...secrets,
    RESTIC_REPOSITORY: normalizeResticRepository(secrets.RESTIC_REPOSITORY),
  });
  const lines = Object.entries(valid).map(([k, v]) => `${k}=${JSON.stringify(v)}`);
  writeAtomic(configPaths().envFile, lines.join("\n") + "\n", true);
}

export function loadSessionState(): SessionState | null {
  const { stateFile } = configPaths();
  if (!existsSync(stateFile)) return null;
  try {
    const raw = JSON.parse(readFileSync(stateFile, "utf8"));
    const parsed = SessionStateSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function saveSessionState(state: SessionState): void {
  ensureConfigDir();
  writeAtomic(
    configPaths().stateFile,
    JSON.stringify(SessionStateSchema.parse(state), null, 2) + "\n",
    true,
  );
}

export function clearSessionState(): void {
  const { stateFile } = configPaths();
  if (existsSync(stateFile)) rmSync(stateFile);
}
