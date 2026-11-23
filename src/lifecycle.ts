import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import {
  VmAgentClient,
  type AgentBackupResult,
  type AgentStatus,
  type SyncInfo,
} from "./api/agent.ts";
import { launchMoonlight } from "./api/moonlight.ts";
import {
  checkTcpPort,
  getLocalTailscale,
  getTailscalePeers,
  getTailscaleSnapshot,
  pingTailscalePeer,
  type LocalTailscale,
  type TailscalePeerInfo,
} from "./api/tailscale.ts";
import { VastClient, type VastAccount, type VastInstance, type VastOffer } from "./api/vast.ts";
import { billedSpend, currentBurn, moneySummary, type Burn, type MoneySummary } from "./billing.ts";
import {
  DEFAULT_TEMPLATE_HASH_ID,
  type Config,
  type Secrets,
  type SessionState,
} from "./config/schema.ts";
import {
  clearSessionState,
  configPaths,
  debugLog,
  loadConfig,
  loadSecrets,
  loadSessionState,
  saveConfig,
  saveSecrets,
  saveSessionState,
} from "./config/store.ts";
import { openUrl } from "./platform.ts";
import { loadRecentMachines, recordRecentMachine } from "./config/recents.ts";
import { publishVmHelper } from "./api/assets.ts";
import { buildOnstartScript } from "./scripts/onstart.ts";

export type BootStageKey =
  | "renting"
  | "booting"
  | "apt"
  | "restic_restore"
  | "nix_sync"
  | "ready"
  | "moonlight";

export const BOOT_STEPS: { key: BootStageKey; label: string }[] = [
  { key: "renting", label: "Renting Offer" },
  { key: "booting", label: "VM Booting" },
  { key: "apt", label: "apt & Restic Init" },
  { key: "restic_restore", label: "Restoring State" },
  { key: "nix_sync", label: "Nix Package Sync" },
  { key: "ready", label: "Tailscale & Sunshine Ready" },
  { key: "moonlight", label: "Launching Moonlight" },
];

export interface BootProgress {
  stage: BootStageKey;
  detail: string;
  instanceId?: number;
  logTail?: string[];
}

const FATAL_VAST_STATES = new Set(["exited", "offline", "unknown"]);
const SUNSHINE_PORT = 47989;
const MAX_CONSECUTIVE_API_ERRORS = 5;
const MISSING_CONFIRMATIONS = 3;

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Vast occasionally returns `instances: null` transiently; only treat an instance as gone
 * (and drop its agent token) after several consecutive misses.
 */
class MissingTracker {
  private misses = 0;
  constructor(private readonly instanceId: number) {}

  observe(instance: VastInstance | null): void {
    if (instance) {
      this.misses = 0;
      return;
    }
    this.misses++;
    debugLog("boot.instance_missing", { instanceId: this.instanceId, misses: this.misses });
    if (this.misses >= MISSING_CONFIRMATIONS) {
      clearSessionStateFor(this.instanceId);
      throw new Error(`Instance #${this.instanceId} no longer exists on Vast.ai.`);
    }
  }
}

function patchSessionStateFor(instanceId: number, patch: Partial<SessionState>): void {
  const current = loadSessionState();
  if (current?.instance_id === instanceId) saveSessionState({ ...current, ...patch });
}

/**
 * Auto-destroys a VM that failed before ever becoming ready (nothing to lose). A VM that was
 * provisioned before may hold unsaved work, so it is left alone.
 */
async function destroyFailedBoot(vast: VastClient, state: SessionState): Promise<string> {
  const current = loadSessionState();
  const provisioned = state.provisioned || (current?.instance_id === state.instance_id && current.provisioned);
  if (provisioned) return " — NOT destroyed (it may hold unsaved work)";
  try {
    await vast.destroyInstance(state.instance_id);
  } catch (err) {
    debugLog("boot.auto_destroy_failed", { instanceId: state.instance_id, error: errMessage(err) });
    return ` — auto-destroy FAILED (${errMessage(err)}); run \`vast-personal down --force\``;
  }
  clearSessionStateFor(state.instance_id);
  return " and was destroyed";
}

/** Only clears state.json if it still belongs to `instanceId` (never wipe a newer session's token). */
function clearSessionStateFor(instanceId: number): void {
  if (loadSessionState()?.instance_id === instanceId) clearSessionState();
}

function getVastBootError(inst: VastInstance): string | null {
  const msg = inst.status_msg?.trim();
  if (msg && /(^error:|unable to start|failed to start|cuda error|gpu error)/i.test(msg)) {
    return msg;
  }
  return null;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Cancelled"));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("Cancelled"));
      },
      { once: true },
    );
  });
}

export function mapAgentStage(stage: string): BootStageKey {
  switch (stage) {
    case "apt":
    case "tailscale":
    case "restic_init":
      return "apt";
    case "restic_restore":
      return "restic_restore";
    case "nix_sync":
      return "nix_sync";
    case "sunshine":
    case "ready":
      return "ready";
    default:
      return "booting";
  }
}

/**
 * `machineId` pins a machine; `recentOnly` restricts to recently used machines. By default a
 * recent machine within the saved max $/hr wins, else the cheapest offer matching the filters.
 */
export async function resolveTargetOffer(
  vast: VastClient,
  cfg: Config,
  target: { machineId?: number; recentOnly?: boolean; auto?: boolean },
): Promise<VastOffer> {
  if (target.machineId) {
    const offers = await vast.getOffersForMachines([target.machineId]);
    const match = offers.find((o) => o.machine_id === target.machineId && o.rentable);
    if (!match) {
      throw new Error(`Machine ${target.machineId} is currently unavailable.`);
    }
    return match;
  }

  if (!target.auto) {
    const recents = loadRecentMachines();
    if (recents.length > 0) {
      const offers = await vast.getOffersForMachines(recents.map((r) => r.machine_id));
      for (const r of recents) {
        const match = offers.find(
          (o) =>
            o.machine_id === r.machine_id &&
            o.rentable &&
            (target.recentOnly || o.dph_total <= cfg.filters.max_dph) &&
            o.disk_space >= cfg.disk_gb,
        );
        if (match) return match;
      }
      if (target.recentOnly) throw new Error("None of your recent machines are currently available.");
    } else if (target.recentOnly) {
      throw new Error("No recent machines yet; rent one via search first.");
    }
  }

  const offers = await vast.searchOffers(cfg.filters, 20);
  if (offers.length === 0) {
    throw new Error("No Vast.ai offers match your saved filters.");
  }
  return offers[0]!;
}

export async function waitForVmReady(
  vast: VastClient,
  cfg: Config,
  secrets: Secrets,
  state: SessionState,
  onProgress: (p: BootProgress) => void,
  signal?: AbortSignal,
): Promise<{ instanceId: number; host: string; agentToken: string }> {
  const { instance_id: instanceId, agent_token: agentToken } = state;

  // 1. Poll Vast.ai until actual_status === "running"
  onProgress({ stage: "booting", detail: `Instance #${instanceId} starting...`, instanceId });
  let instance: VastInstance | null = null;
  let lastLoggedPoll = "";
  const bootDeadline = Date.now() + 10 * 60_000;
  const missing = new MissingTracker(instanceId);
  let apiErrors = 0;

  while (Date.now() < bootDeadline) {
    if (signal?.aborted) throw new Error("Cancelled");
    try {
      instance = await vast.getInstance(instanceId);
      apiErrors = 0;
    } catch (err) {
      if (++apiErrors >= MAX_CONSECUTIVE_API_ERRORS) throw err;
      debugLog("boot.vast_poll_error", { instanceId, error: errMessage(err) });
      await sleep(3000, signal);
      continue;
    }
    if (!instance) {
      missing.observe(null);
      await sleep(3000, signal);
      continue;
    }
    missing.observe(instance);

    const status = instance.actual_status?.toLowerCase() ?? "";
    const curState = instance.cur_state?.toLowerCase() ?? "";
    const intended = instance.intended_status?.toLowerCase() ?? "";
    const statusMsg = instance.status_msg?.trim() ?? "";

    const pollSnap = `${status}|${curState}|${intended}|${statusMsg}`;
    if (pollSnap !== lastLoggedPoll) {
      debugLog("boot.vast_poll", {
        instanceId,
        actual_status: instance.actual_status,
        cur_state: instance.cur_state,
        intended_status: instance.intended_status,
        status_msg: instance.status_msg,
        public_ipaddr: instance.public_ipaddr,
      });
      lastLoggedPoll = pollSnap;
    }

    if (status === "running") break;

    const bootErr = getVastBootError(instance);
    if (bootErr) {
      debugLog("boot.fatal_msg", { instanceId, bootErr, actual_status: status, intended_status: intended });
      throw new Error(
        `Instance #${instanceId} failed to boot (${bootErr})${await destroyFailedBoot(vast, state)}.`,
      );
    }

    if (intended === "stopped") {
      debugLog("boot.stopped", { instanceId, status, statusMsg });
      throw new Error(
        `Instance #${instanceId} is stopped (${status || "no status"}${statusMsg ? `: ${statusMsg}` : ""}). Start it from [3] Active VM / \`vast-personal up\`, or destroy it.`,
      );
    }

    if (FATAL_VAST_STATES.has(status)) {
      debugLog("boot.fatal_state", { instanceId, status, intended, statusMsg });
      throw new Error(
        `Instance #${instanceId} entered "${status}" state (${statusMsg || "no details"})${await destroyFailedBoot(vast, state)}.`,
      );
    }

    const stateSummary = [
      `actual=${status || "null"}`,
      intended ? `intended=${intended}` : "",
      curState ? `cur=${curState}` : "",
    ]
      .filter(Boolean)
      .join(" ");

    onProgress({
      stage: "booting",
      detail: `Instance #${instanceId}: ${stateSummary}${statusMsg ? ` · ${statusMsg}` : ""}`,
      instanceId,
    });
    await sleep(3000, signal);
  }

  if (instance?.actual_status?.toLowerCase() !== "running") {
    debugLog("boot.timeout", {
      instanceId,
      actual_status: instance?.actual_status,
      cur_state: instance?.cur_state,
      intended_status: instance?.intended_status,
      status_msg: instance?.status_msg,
    });
    // Do NOT auto-destroy on timeout — KVM VMs with high RAM can legitimately take >10m to load.
    throw new Error(
      `Instance #${instanceId} is still loading after 10m (NOT destroyed). Check [3] Active VM or run \`vast-personal status\`.`,
    );
  }

  // 2. Poll VM HTTP agent + Sunshine TCP 47989
  // Probe all candidate hosts until one authenticates with this VM's unique agentToken
  // (prevents latching onto a stale Tailscale peer IP from a previous VM).
  onProgress({ stage: "apt", detail: "VM is running — waiting for apt & Tailscale to come online...", instanceId });
  const readyDeadline = Date.now() + 15 * 60_000;
  let verifiedHost = "";
  let lastAgentLog = "";
  let lastVastHealthCheck = Date.now();
  let lastVastLogCheck = 0;
  let vastLogTail: string[] = [];
  let probeAttempt = 0;

  while (Date.now() < readyDeadline) {
    if (signal?.aborted) throw new Error("Cancelled");
    probeAttempt++;

    // Before VM agent is reachable over Tailscale, poll Vast.ai serial console logs (where cloud-init
    // prints onstart output) so any onstart failure surfaces immediately without needing Tailscale.
    if (!verifiedHost && Date.now() - lastVastLogCheck >= 15_000) {
      lastVastLogCheck = Date.now();
      const rawLogs = await vast.getInstanceLogs(instanceId, 100).catch(() => null);
      if (rawLogs) {
        const cleanLines = rawLogs
          .replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b[A-Z]|\r/g, "")
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean);
        vastLogTail = cleanLines.slice(-6).map((l) => l.slice(0, 120));
        debugLog("boot.vast_logs_tail", { instanceId, lines: vastLogTail });

        const explicitErr = cleanLines.find((l) => l.includes("[vast-personal] ERROR:"));
        if (explicitErr) {
          const msg = `VM onstart failed: ${explicitErr.split("[vast-personal] ERROR:")[1]?.trim() || explicitErr}`;
          debugLog("boot.console_error", { instanceId, msg, context: cleanLines.slice(-15) });
          throw new Error(msg);
        }
        const scriptFail = cleanLines.find(
          (l) =>
            l.includes("vast-personal-onstart.sh:") &&
            /(syntax error|command not found|No such file|Permission denied)/i.test(l),
        );
        if (scriptFail) {
          const msg = `VM onstart failed: ${scriptFail}`;
          debugLog("boot.console_error", { instanceId, msg, context: cleanLines.slice(-15) });
          throw new Error(msg);
        }
        if (cleanLines.some((l) => l.includes("Failed to run module scripts-per-boot"))) {
          const context = cleanLines
            .filter((l) => l.includes("cloud-init") || l.includes("vast-personal"))
            .slice(-6)
            .join("\n");
          const msg = `VM cloud-init onstart failed:\n${context}`;
          debugLog("boot.console_error", { instanceId, msg, context: cleanLines.slice(-15) });
          throw new Error(msg);
        }
      }
    }

    // Periodically verify Vast instance is still running during apt/restic/nix provisioning
    if (Date.now() - lastVastHealthCheck >= 30_000) {
      lastVastHealthCheck = Date.now();
      let fresh: VastInstance | null | undefined;
      try {
        fresh = await vast.getInstance(instanceId);
      } catch (err) {
        debugLog("boot.health_check_error", { instanceId, error: errMessage(err) });
      }
      if (fresh !== undefined) missing.observe(fresh);
      const stLower = fresh?.actual_status?.toLowerCase() ?? "";
      if (fresh?.intended_status?.toLowerCase() === "stopped") {
        throw new Error(`Instance #${instanceId} was stopped during provisioning.`);
      }
      if (fresh && FATAL_VAST_STATES.has(stLower)) {
        debugLog("boot.died_mid_provision", { instanceId, status: stLower, msg: fresh.status_msg });
        throw new Error(
          `Instance #${instanceId} stopped unexpectedly during provisioning (${stLower}: ${fresh.status_msg || "no details"}) — NOT destroyed.`,
        );
      }
    }

    const ts = secrets.TS_AUTHKEY ? await getTailscaleSnapshot(cfg.hostname, cfg.paths.tailscale) : null;
    if (ts && !ts.local.ok) {
      onProgress({
        stage: "apt",
        detail: `${ts.local.problem} The VM keeps booting meanwhile (check #${probeAttempt}).`,
        instanceId,
        logTail: vastLogTail.length > 0 ? vastLogTail : undefined,
      });
      await sleep(3000, signal);
      continue;
    }

    const candidates: string[] = [];
    let tsOnlineCount = 0;
    let tsTotalCount = 0;
    if (verifiedHost) {
      candidates.push(verifiedHost);
    } else {
      if (cfg.host_override) candidates.push(cfg.host_override);
      if (state.agent_host) candidates.push(state.agent_host);
      if (ts) {
        const peers = ts.peers;
        tsTotalCount = peers.length;
        for (const p of peers) {
          if (p.online && p.ip) {
            tsOnlineCount++;
            candidates.push(p.ip);
          }
        }
      } else if (instance.public_ipaddr) {
        candidates.push(instance.public_ipaddr);
      }
    }

    const uniqueCandidates = [...new Set(candidates)];
    if (uniqueCandidates.length === 0) {
      onProgress({
        stage: "apt",
        detail: secrets.TS_AUTHKEY
          ? `Waiting for Tailscale peer "${cfg.hostname}" (${tsOnlineCount}/${tsTotalCount} online, check #${probeAttempt}) — apt & tailscale installing on VM`
          : `Waiting for VM network address (check #${probeAttempt})...`,
        instanceId,
        logTail: vastLogTail.length > 0 ? vastLogTail : undefined,
      });
    }

    let gotStatus = false;
    let lastProbeErr = "";
    for (const host of uniqueCandidates) {
      const agent = new VmAgentClient(host, cfg.agent_port, agentToken);
      try {
        const st = await agent.getStatus(2500);
        gotStatus = true;
        if (!verifiedHost) {
          verifiedHost = host;
          patchSessionStateFor(instanceId, { agent_host: verifiedHost });
          debugLog("boot.agent_verified", { instanceId, host: verifiedHost });
        }
        const snap = `${st.stage}|${st.sunshine_ready}|${st.error ?? ""}`;
        if (snap !== lastAgentLog) {
          debugLog("boot.agent_status", { instanceId, host: verifiedHost, status: st });
          lastAgentLog = snap;
        }
        if (st.stage === "error") {
          const tail = st.log_tail?.slice(-3).join(" | ");
          throw new Error(`VM onstart failed: ${st.error || "unknown error"}${tail ? ` — ${tail}` : ""}`);
        }
        const mapped = mapAgentStage(st.stage);
        onProgress({
          stage: mapped,
          detail: `VM stage: ${st.stage} · agent ${verifiedHost}:${cfg.agent_port} · Sunshine: ${st.sunshine_ready ? "listening" : "starting"}`,
          instanceId,
          logTail: st.log_tail,
        });

        if (st.stage === "ready" && st.sunshine_ready) {
          const reachable = await checkTcpPort(verifiedHost, SUNSHINE_PORT, 2000);
          debugLog("boot.sunshine_tcp", { instanceId, host: verifiedHost, port: SUNSHINE_PORT, reachable });
          if (reachable) {
            onProgress({
              stage: "moonlight",
              detail: `Sunshine ready on ${verifiedHost}:${SUNSHINE_PORT}`,
              instanceId,
              logTail: st.log_tail,
            });
            patchSessionStateFor(instanceId, { provisioned: true });
            return { instanceId, host: verifiedHost, agentToken };
          }
          onProgress({
            stage: "ready",
            detail: `Sunshine listening locally on VM — verifying tunnel to ${verifiedHost}:${SUNSHINE_PORT}...`,
            instanceId,
            logTail: st.log_tail,
          });
        }
        break;
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("VM onstart failed:")) {
          throw err;
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        lastProbeErr = `${host}: ${errMsg}`;
        if (`${host}:${errMsg}` !== lastAgentLog) {
          debugLog("boot.agent_probe_miss", { instanceId, host, error: errMsg });
          lastAgentLog = `${host}:${errMsg}`;
        }
      }
    }

    if (!gotStatus && uniqueCandidates.length > 0) {
      onProgress({
        stage: "apt",
        detail: `Probing VM agent (${uniqueCandidates.join(", ")}:${cfg.agent_port}, try #${probeAttempt}) — ${lastProbeErr || "waiting for response"}`,
        instanceId,
        logTail: vastLogTail.length > 0 ? vastLogTail : undefined,
      });
    }

    await sleep(3000, signal);
  }

  throw new Error(
    `Timed out waiting for Sunshine on ${verifiedHost || cfg.hostname}:${SUNSHINE_PORT} (VM NOT destroyed — check [3] Active VM).`,
  );
}

/**
 * The VM is only reachable over Tailscale when an auth key is configured, so renting or starting
 * one while this machine is off the tailnet just bills for a VM nobody can reach.
 */
export async function requireLocalTailscale(cfg: Config, secrets: Secrets, signal?: AbortSignal): Promise<void> {
  if (!secrets.TS_AUTHKEY) return;
  let local = await getLocalTailscale(cfg.paths.tailscale);
  for (let i = 0; i < 5 && local.state === "Starting"; i++) {
    await sleep(2000, signal);
    local = await getLocalTailscale(cfg.paths.tailscale);
  }
  if (!local.ok) throw new Error(`${local.problem} Nothing was rented or started.`);
}

export async function provisionAndBoot(
  vast: VastClient,
  cfg: Config,
  secrets: Secrets,
  offer: VastOffer,
  onProgress: (p: BootProgress) => void,
  signal?: AbortSignal,
): Promise<{ instanceId: number; host: string; agentToken: string }> {
  // Never overwrite state.json while an existing VM is still alive (would lose its agent_token!)
  const existingState = loadSessionState();
  if (existingState) {
    // Must not swallow API errors here: treating a blip as "gone" would rent a second VM.
    const alive = await vast.getInstance(existingState.instance_id);
    if (alive) {
      throw new Error(
        `Instance #${existingState.instance_id} is still active. Back up & destroy it before renting another VM.`,
      );
    }
    clearSessionStateFor(existingState.instance_id);
  }
  if (signal?.aborted) throw new Error("Cancelled");

  onProgress({
    stage: "renting",
    detail: `Offer #${offer.id} (m:${offer.machine_id} · ${offer.gpu_name} · $${offer.dph_total.toFixed(2)}/hr)`,
  });

  await requireLocalTailscale(cfg, secrets, signal);

  // Done before renting so a storage problem never leaves a billing VM behind.
  const helperUrl = await publishVmHelper(secrets);
  if (signal?.aborted) throw new Error("Cancelled");

  const creditAtStart = await getCredit(vast);
  const agentToken = randomBytes(32).toString("hex");
  const onstart = buildOnstartScript({
    hostname: cfg.hostname,
    agentPort: cfg.agent_port,
    helperUrl,
  });

  const env: Record<string, string> = {
    TS_AUTHKEY: secrets.TS_AUTHKEY,
    AWS_ACCESS_KEY_ID: secrets.AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: secrets.AWS_SECRET_ACCESS_KEY,
    RESTIC_REPOSITORY: secrets.RESTIC_REPOSITORY,
    RESTIC_PASSWORD: secrets.RESTIC_PASSWORD,
    VAST_PERSONAL_AGENT_TOKEN: agentToken,
    VAST_PERSONAL_AGENT_PORT: String(cfg.agent_port),
    VAST_PERSONAL_HOSTNAME: cfg.hostname,
  };

  const instanceId = await vast.rentOffer(offer.id, {
    templateHashId: cfg.template_hash_id,
    diskGb: cfg.disk_gb,
    env,
    onstart,
    label: "vast-personal",
  });
  try {
    recordRecentMachine(offer);
  } catch (err) {
    debugLog("recents.write_error", { error: errMessage(err) });
  }

  const state: SessionState = {
    instance_id: instanceId,
    machine_id: offer.machine_id,
    agent_token: agentToken,
    started_at: new Date().toISOString(),
    ...(creditAtStart != null ? { credit_at_start: creditAtStart } : {}),
  };
  saveSessionState(state);

  return await waitForVmReady(vast, cfg, secrets, state, onProgress, signal);
}

/** Account credit, or null when Vast can't be asked (never blocks the caller). */
export async function getCredit(vast: VastClient): Promise<number | null> {
  try {
    return (await vast.getAccount()).credit;
  } catch (err) {
    debugLog("vast.account_error", { error: errMessage(err) });
    return null;
  }
}

export type ExistingSession =
  | { kind: "none" }
  | { kind: "booting"; state: SessionState; instance: VastInstance }
  | { kind: "ready"; state: SessionState; instance: VastInstance; host: string; stopped: boolean };

export async function inspectExistingSession(
  vast: VastClient,
  cfg: Config,
): Promise<ExistingSession> {
  const state = loadSessionState();
  if (!state) return { kind: "none" };

  const instance = await vast.getInstance(state.instance_id);
  if (!instance) {
    clearSessionStateFor(state.instance_id);
    return { kind: "none" };
  }

  if (isStoppedInstance(instance)) {
    return { kind: "ready", state, instance, host: state.agent_host ?? cfg.hostname, stopped: true };
  }

  const host = await resolveVmHost(cfg, state, instance);

  if (instance.actual_status?.toLowerCase() === "running") {
    const agent = new VmAgentClient(host, cfg.agent_port, state.agent_token);
    const st = await agent.getStatus(2000).catch(() => null);
    if (st && st.stage === "ready" && st.sunshine_ready) {
      return { kind: "ready", state, instance, host, stopped: false };
    }
  }

  return { kind: "booting", state, instance };
}

export async function findActiveInstance(vast: VastClient): Promise<{
  instance: VastInstance | null;
  state: SessionState | null;
}> {
  const state = loadSessionState();
  if (state) {
    const inst = await vast.getInstance(state.instance_id);
    if (inst) return { instance: inst, state };
  }
  const list = await vast.listInstances();
  const tagged = list.find((i) => i.label === "vast-personal") ?? null;
  const matchingState = tagged && state && state.instance_id === tagged.id ? state : null;
  return { instance: tagged, state: matchingState };
}

export async function resolveVmHost(
  cfg: Config,
  state: SessionState | null,
  instance: VastInstance | null,
): Promise<string> {
  if (cfg.host_override) return cfg.host_override;
  // The cached host goes stale when Tailscale re-registers the VM (e.g. after stop/start), so verify it.
  if (state?.agent_host) {
    const ok = await new VmAgentClient(state.agent_host, cfg.agent_port, state.agent_token)
      .getStatus(1500)
      .then(() => true)
      .catch(() => false);
    if (ok) return state.agent_host;
  }
  const peers = await getTailscalePeers(cfg.hostname, cfg.paths.tailscale);
  if (state?.agent_token) {
    for (const p of peers) {
      if (!p.online || !p.ip || p.ip === state.agent_host) continue;
      const ok = await new VmAgentClient(p.ip, cfg.agent_port, state.agent_token)
        .getStatus(1500)
        .then(() => true)
        .catch(() => false);
      if (ok) {
        patchSessionStateFor(state.instance_id, { agent_host: p.ip });
        return p.ip;
      }
    }
  }
  if (state?.agent_host) return state.agent_host;
  const firstOnline = peers.find((p) => p.online && p.ip);
  if (firstOnline?.ip) return firstOnline.ip;
  return instance?.public_ipaddr || cfg.hostname;
}

export function isStoppedInstance(instance: VastInstance): boolean {
  return (
    instance.intended_status?.toLowerCase() === "stopped" &&
    instance.actual_status?.toLowerCase() !== "running"
  );
}

/** Starts a stopped VM (disk retained) and waits until Sunshine is reachable again. */
export async function resumeStoppedVm(
  vast: VastClient,
  cfg: Config,
  secrets: Secrets,
  state: SessionState,
  onProgress: (p: BootProgress) => void,
  signal?: AbortSignal,
): Promise<{ instanceId: number; host: string; agentToken: string }> {
  const instanceId = state.instance_id;
  await requireLocalTailscale(cfg, secrets, signal);
  onProgress({ stage: "booting", detail: `Starting stopped instance #${instanceId}...`, instanceId });
  await vast.startInstance(instanceId);

  // Right after a start request Vast still reports the old actual_status ("exited"/"stopped") for a
  // while, which waitForVmReady would treat as fatal.
  const deadline = Date.now() + 5 * 60_000;
  for (;;) {
    const inst = await vast.getInstance(instanceId);
    if (!inst) {
      clearSessionStateFor(instanceId);
      throw new Error(`Instance #${instanceId} no longer exists on Vast.ai.`);
    }
    const actual = inst.actual_status?.toLowerCase() ?? "";
    const intended = inst.intended_status?.toLowerCase() ?? "";
    if (intended !== "stopped" && actual !== "exited" && actual !== "stopped") break;
    if (Date.now() > deadline) {
      throw new Error(
        `Instance #${instanceId} did not leave "${actual || "stopped"}" within 5m after start (the GPU may be in use by another renter).`,
      );
    }
    onProgress({
      stage: "booting",
      detail: `Instance #${instanceId}: waiting for start (actual=${actual || "null"} intended=${intended || "null"})`,
      instanceId,
    });
    await sleep(3000, signal);
  }
  return await waitForVmReady(vast, cfg, secrets, state, onProgress, signal);
}

export async function backupActiveVm(vast: VastClient, cfg: Config): Promise<AgentBackupResult> {
  const { instance, state } = await findActiveInstance(vast);
  if (!instance) {
    throw new Error("No active Vast.ai instance found.");
  }
  return await backupInstance(cfg, instance, state);
}

async function backupInstance(
  cfg: Config,
  instance: VastInstance,
  state: SessionState | null,
): Promise<AgentBackupResult> {
  if (!state?.agent_token) {
    throw new Error("Missing local agent token in state.json; cannot authenticate to VM agent.");
  }
  const host = await resolveVmHost(cfg, state, instance);
  const agent = new VmAgentClient(host, cfg.agent_port, state.agent_token);
  return await agent.runBackup();
}

export async function downActiveVm(
  vast: VastClient,
  cfg: Config,
  opts: { force?: boolean; onLog?: (msg: string) => void } = {},
): Promise<{ instanceId: number; backedUp: boolean }> {
  const log = opts.onLog ?? (() => {});
  const { instance, state } = await findActiveInstance(vast);
  if (!instance) {
    const stale = loadSessionState();
    if (stale) {
      clearSessionStateFor(stale.instance_id);
      log(`Instance #${stale.instance_id} no longer exists on Vast.ai; cleared stale local session.`);
      return { instanceId: stale.instance_id, backedUp: false };
    }
    throw new Error("No active Vast.ai instance found.");
  }
  const instanceId = instance.id;

  let backedUp = false;
  if (!opts.force) {
    if (isStoppedInstance(instance)) {
      throw new Error(
        `Instance #${instanceId} is stopped, so its agent can't run a backup. Start it first, or destroy without backup (--force).`,
      );
    }
    log(`Running restic backup on instance #${instanceId}...`);
    try {
      const res = await backupInstance(cfg, instance, state);
      if (!res.ok) {
        throw new Error(
          `Backup failed (exit ${res.exit_code}). Aborting destroy (use --force to override).\n${res.output}`,
        );
      }
      backedUp = true;
      log("Backup succeeded.");
    } catch (err) {
      if (err instanceof Error && err.message.includes("Aborting destroy")) throw err;
      throw new Error(
        `Backup failed: ${err instanceof Error ? err.message : String(err)}. Aborting destroy (use --force to override).`,
      );
    }
  } else {
    log("Skipping backup (--force).");
  }

  log(`Destroying instance #${instanceId}...`);
  await vast.destroyInstance(instanceId);
  clearSessionStateFor(instanceId);
  log(`Instance #${instanceId} destroyed.`);
  return { instanceId, backedUp };
}

export interface AccountInstance {
  instance: VastInstance;
  /** True only for the instance state.json (and thus our agent token) belongs to. */
  tracked: boolean;
  burn: Burn;
}

export async function listAccountInstances(vast: VastClient): Promise<AccountInstance[]> {
  const state = loadSessionState();
  const list = await vast.listInstances();
  return list.map((instance) => ({
    instance,
    tracked: state?.instance_id === instance.id,
    burn: currentBurn(instance),
  }));
}

export interface ActiveStatusInfo {
  instance: VastInstance | null;
  state: SessionState | null;
  host: string;
  peer: TailscalePeerInfo | null;
  pingMs: number | null;
  agent: AgentStatus | null;
  uptimeSeconds: number;
  estimatedCost: number;
  /** null when the account endpoint failed. */
  account: VastAccount | null;
  burn: Burn | null;
  /** Credit consumed since rent, per Vast's own billing. */
  billedSpend: number | null;
  /** Other instances on the account that are not the one shown (they bill too). */
  others: AccountInstance[];
  localTailscale: LocalTailscale;
}

export async function getActiveStatus(vast: VastClient, cfg: Config): Promise<ActiveStatusInfo> {
  const [{ instance, state }, account, all] = await Promise.all([
    findActiveInstance(vast),
    vast.getAccount().catch((err) => {
      debugLog("vast.account_error", { error: errMessage(err) });
      return null;
    }),
    listAccountInstances(vast),
  ]);
  const { local: localTailscale, peers } = await getTailscaleSnapshot(cfg.hostname, cfg.paths.tailscale);
  const host = await resolveVmHost(cfg, state, instance);
  const peer = peers.find((p) => p.ip === host) ?? null;

  let pingMs: number | null = null;
  if (peer?.online) {
    pingMs = await pingTailscalePeer(peer.ip || cfg.hostname, cfg.paths.tailscale);
  }

  let agent: AgentStatus | null = null;
  if (instance && state?.agent_token) {
    const client = new VmAgentClient(host, cfg.agent_port, state.agent_token);
    agent = await client.getStatus(2000).catch(() => null);
  }

  const startMs = instance?.start_date
    ? instance.start_date * 1000
    : state?.started_at
      ? Date.parse(state.started_at)
      : Date.now();
  const uptimeSeconds = instance ? Math.max(0, Math.floor((Date.now() - startMs) / 1000)) : 0;
  const estimatedCost = instance ? (uptimeSeconds / 3600) * (instance.dph_total || 0) : 0;

  return {
    instance,
    state,
    host,
    peer,
    pingMs,
    agent,
    uptimeSeconds,
    estimatedCost,
    account,
    burn: instance ? currentBurn(instance) : null,
    billedSpend: instance && state?.instance_id === instance.id ? billedSpend(state, account?.credit ?? null) : null,
    others: all.filter((a) => a.instance.id !== instance?.id),
    localTailscale,
  };
}

export function statusMoney(info: ActiveStatusInfo): MoneySummary {
  return moneySummary({
    burn: info.burn,
    estimatedCost: info.estimatedCost,
    billedSpend: info.billedSpend,
    credit: info.account?.credit ?? null,
    othersBurn: info.others.reduce((sum, o) => sum + o.burn.perHour, 0),
  });
}

/** One-line warning about other instances on the account that are billing, or null. */
export function othersWarning(others: AccountInstance[]): string | null {
  if (others.length === 0) return null;
  const burn = others.reduce((sum, o) => sum + o.burn.perHour, 0);
  const ids = others.map((o) => `#${o.instance.id}`).join(", ");
  return `${others.length} other instance${others.length > 1 ? "s" : ""} on the account (${ids}) billing $${burn.toFixed(2)}/hr`;
}

/**
 * Destroys any instance on the account. The tracked session goes through downActiveVm so it is
 * backed up first (unless forced); anything else has no agent token, so it can only be destroyed.
 */
export async function destroyInstanceById(
  vast: VastClient,
  cfg: Config,
  instanceId: number,
  opts: { force?: boolean; onLog?: (msg: string) => void } = {},
): Promise<{ instanceId: number; backedUp: boolean }> {
  const state = loadSessionState();
  if (state?.instance_id === instanceId) return await downActiveVm(vast, cfg, opts);
  const log = opts.onLog ?? (() => {});
  log(`Destroying untracked instance #${instanceId} (no backup possible)...`);
  await vast.destroyInstance(instanceId);
  log(`Instance #${instanceId} destroyed.`);
  return { instanceId, backedUp: false };
}

/** Tailscale CGNAT range (100.64.0.0/10), MagicDNS names, or the bare VM hostname. */
export function isTailnetHost(host: string, cfg: Config): boolean {
  const m = /^100\.(\d+)\./.exec(host);
  if (m) return Number(m[1]) >= 64 && Number(m[1]) <= 127;
  return host === cfg.hostname || host.endsWith(".ts.net");
}

export async function connectMoonlight(
  vast: VastClient,
  cfg: Config,
  hostOverride?: string,
): Promise<{ exitCode: number; elapsedMs: number }> {
  let host = hostOverride;
  if (!host) {
    const { instance, state } = await findActiveInstance(vast);
    if (!instance) throw new Error("No active Vast.ai instance found.");
    if (instance.actual_status?.toLowerCase() !== "running") {
      throw new Error(
        `Instance #${instance.id} is not running yet (status: ${instance.actual_status || "starting"}).`,
      );
    }
    host = await resolveVmHost(cfg, state, instance);
  }
  const reachable = await checkTcpPort(host, SUNSHINE_PORT, 2500);
  if (!reachable) {
    const local = isTailnetHost(host, cfg) ? await getLocalTailscale(cfg.paths.tailscale) : null;
    if (local && !local.ok) throw new Error(`${local.problem} Can't reach the VM at ${host}.`);
    throw new Error(
      `Sunshine is not reachable yet on ${host}:${SUNSHINE_PORT}. Wait until provisioning finishes.`,
    );
  }
  const startedAt = Date.now();
  const exitCode = await launchMoonlight(host, "Desktop", cfg.paths.moonlight);
  return { exitCode, elapsedMs: Date.now() - startedAt };
}

export async function runInitWizard(): Promise<void> {
  const existingCfg = loadConfig();
  let existingSecrets: Partial<Secrets> = {};
  try {
    existingSecrets = loadSecrets();
  } catch {
    // Fresh init
  }

  const rl = createInterface({ input: stdin, output: stdout });
  const ask = async (label: string, fallback = "", secret = false): Promise<string> => {
    const hint = fallback ? (secret ? " [****]" : ` [${fallback}]`) : "";
    const ans = (await rl.question(`${label}${hint}: `)).trim();
    return ans || fallback;
  };

  console.log(`\nvast-personal setup (${configPaths().dir})\n`);
  try {
    const VAST_API_KEY = await ask("Vast.ai API key", existingSecrets.VAST_API_KEY ?? "", true);
    const TS_AUTHKEY = await ask(
      "Tailscale Reusable + Ephemeral auth key (optional if using host_override)",
      existingSecrets.TS_AUTHKEY ?? "",
      true,
    );
    const AWS_ACCESS_KEY_ID = await ask(
      "Cloudflare R2 Access Key ID",
      existingSecrets.AWS_ACCESS_KEY_ID ?? "",
      true,
    );
    const AWS_SECRET_ACCESS_KEY = await ask(
      "Cloudflare R2 Secret Access Key",
      existingSecrets.AWS_SECRET_ACCESS_KEY ?? "",
      true,
    );
    const RESTIC_REPOSITORY = await ask(
      "Restic repository (e.g. s3:https://<account>.r2.cloudflarestorage.com/<bucket>)",
      existingSecrets.RESTIC_REPOSITORY ?? "",
    );
    const RESTIC_PASSWORD = await ask(
      "Restic repo password",
      existingSecrets.RESTIC_PASSWORD ?? "",
      true,
    );

    const country = await ask(
      "Default country/continent filter (e.g. EU, NA, FR,DE — blank for any)",
      existingCfg.filters.country,
    );
    const gpu = await ask("Default GPU filter (blank for any)", existingCfg.filters.gpu);
    const maxDph = Number(await ask("Max $/hr", String(existingCfg.filters.max_dph))) || 1.5;
    const minDisk = Number(await ask("VM disk size GB", String(existingCfg.disk_gb))) || 80;
    const maxDownTb =
      Number(await ask("Max download $/TB", String(existingCfg.filters.max_down_tb))) || 10;
    const maxUpTb =
      Number(await ask("Max upload $/TB", String(existingCfg.filters.max_up_tb))) || 10;
    const moonlightPath = await ask(
      "Moonlight binary override (blank for auto)",
      existingCfg.paths.moonlight ?? "",
    );
    const tailscalePath = await ask(
      "Tailscale binary override (blank for auto)",
      existingCfg.paths.tailscale ?? "",
    );

    saveSecrets({
      VAST_API_KEY,
      TS_AUTHKEY,
      AWS_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY,
      RESTIC_REPOSITORY,
      RESTIC_PASSWORD,
    });

    saveConfig({
      ...existingCfg,
      template_hash_id: existingCfg.template_hash_id || DEFAULT_TEMPLATE_HASH_ID,
      disk_gb: minDisk,
      paths: {
        ...(moonlightPath ? { moonlight: moonlightPath } : {}),
        ...(tailscalePath ? { tailscale: tailscalePath } : {}),
      },
      filters: {
        ...existingCfg.filters,
        country,
        gpu,
        min_disk: minDisk,
        max_dph: maxDph,
        max_down_tb: maxDownTb,
        max_up_tb: maxUpTb,
      },
    });

    console.log(`\nSaved config to ${configPaths().configFile} and secrets to ${configPaths().envFile}`);
  } finally {
    rl.close();
  }
}

export function formatBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (Math.abs(n) >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return i === 0 ? `${n} B` : `${n.toFixed(1)} ${units[i]}`;
}

/** One-line VM sync health; `vmNow` is the VM's clock so client clock skew doesn't matter. */
export function formatSyncSummary(sync: SyncInfo | undefined, vmNow?: number): string {
  if (!sync) return "unknown (agent predates periodic sync)";
  const now = vmNow ?? Date.now() / 1000;
  const ago = (ts: number | undefined) => formatDuration(Math.max(0, Math.round(now - (ts ?? now))));
  if (!sync.enabled) return "waiting for initial restore";
  const schedule = `every ${formatDuration(sync.interval_sec)}, ${sync.snapshots.length} snapshots (${sync.retention ?? `last ${sync.keep_last}`})`;
  if (sync.running) return `syncing now (${sync.running.trigger}, ${ago(sync.running.started_at)}) · ${schedule}`;
  const last = sync.last_attempt;
  if (!last) return `no sync yet · ${schedule}`;
  if (!last.ok) {
    const lastOk = sync.last_success ? `last ok ${ago(sync.last_success.finished_at)} ago` : "never succeeded";
    return `FAILING x${sync.consecutive_failures} (${lastOk}): ${last.error ?? "unknown error"}`;
  }
  const added = last.data_added != null ? ` (+${formatBytes(last.data_added)})` : "";
  const stale = sync.healthy ? "" : " · STALE";
  return `ok ${ago(last.finished_at)} ago${added} · ${schedule}${stale}`;
}

export async function openVmWebUi(vast: VastClient, cfg: Config): Promise<string> {
  const { instance, state } = await findActiveInstance(vast);
  if (!instance) throw new Error("No active Vast.ai instance found.");
  if (!state?.agent_token) {
    throw new Error("Missing local agent token in state.json; cannot authenticate to VM agent.");
  }
  const host = await resolveVmHost(cfg, state, instance);
  const url = new VmAgentClient(host, cfg.agent_port, state.agent_token).webUrl();
  openUrl(url);
  return `http://${host}:${cfg.agent_port}/`;
}

export function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return h > 0 ? `${h}h ${m}m ${s}s` : `${m}m ${s}s`;
}
