import { createConnection } from "node:net";
import { debugLog } from "../config/store.ts";
import { resolveTailscale } from "../platform.ts";

export interface TailscalePeerInfo {
  online: boolean;
  ip: string | null;
  dnsName: string | null;
  connection: "Direct" | "DERP" | "Unknown";
  relay: string | null;
}

interface RawPeer {
  HostName?: string;
  DNSName?: string;
  TailscaleIPs?: string[];
  Online?: boolean;
  CurAddr?: string;
  Relay?: string;
}

interface RawTailscaleStatus {
  BackendState?: string;
  Peer?: Record<string, RawPeer>;
}

export interface LocalTailscale {
  ok: boolean;
  /** BackendState, or "not running" / "not installed" when the CLI can't reach the daemon. */
  state: string;
  /** What to do about it; null when ok. */
  problem: string | null;
}

export interface TailscaleSnapshot {
  local: LocalTailscale;
  peers: TailscalePeerInfo[];
}

export function describeLocalTailscale(state: string, stderr = ""): LocalTailscale {
  if (state === "Running") return { ok: true, state, problem: null };
  const problem =
    state === "not installed"
      ? "Tailscale isn't installed on this Mac (or set paths.tailscale in config.toml)."
      : state === "NeedsLogin"
        ? "Tailscale on this Mac is logged out — log in via the Tailscale app or `tailscale login`."
        : state === "Stopped"
          ? "Tailscale on this Mac is turned off — turn it on in the Tailscale app or run `tailscale up`."
          : state === "Starting"
            ? "Tailscale on this Mac is still connecting."
            : `Tailscale on this Mac isn't running — open the Tailscale app.${stderr ? ` (${stderr})` : ""}`;
  return { ok: false, state, problem };
}

async function readStatus(bin: string): Promise<{ local: LocalTailscale; data: RawTailscaleStatus | null }> {
  let out = "";
  let errOut = "";
  let exit = -1;
  try {
    const proc = Bun.spawn([bin, "status", "--json"], { stdout: "pipe", stderr: "pipe" });
    [out, errOut, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
  } catch (e) {
    debugLog("tailscale.spawn_error", { bin, error: e instanceof Error ? e.message : String(e) });
    return { local: describeLocalTailscale("not installed"), data: null };
  }
  let data: RawTailscaleStatus | null = null;
  try {
    data = JSON.parse(out) as RawTailscaleStatus;
  } catch {
    data = null;
  }
  // `status --json` exits non-zero when stopped/logged out but still prints BackendState.
  if (data?.BackendState) return { local: describeLocalTailscale(data.BackendState), data };
  const stderrLine = errOut.trim().split("\n")[0]?.slice(0, 120) ?? "";
  debugLog("tailscale.status_error", { bin, exit, stderr: stderrLine });
  return { local: describeLocalTailscale("not running", stderrLine), data: null };
}

export async function getLocalTailscale(overrideBin?: string): Promise<LocalTailscale> {
  return (await readStatus(resolveTailscale(overrideBin))).local;
}

export async function getTailscaleSnapshot(
  hostname: string,
  overrideBin?: string,
): Promise<TailscaleSnapshot> {
  const { local, data } = await readStatus(resolveTailscale(overrideBin));
  // A stopped daemon can still list peers from its last netmap; none of them are reachable.
  return { local, peers: local.ok && data ? matchPeers(data, hostname) : [] };
}

export async function getTailscalePeers(
  hostname: string,
  overrideBin?: string,
): Promise<TailscalePeerInfo[]> {
  return (await getTailscaleSnapshot(hostname, overrideBin)).peers;
}

function matchPeers(data: RawTailscaleStatus, hostname: string): TailscalePeerInfo[] {
  const escaped = hostname.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const nameRe = new RegExp(`^${escaped}(-\\d+)?$`);
  const matches: TailscalePeerInfo[] = [];

  for (const peer of Object.values(data.Peer ?? {})) {
    const hostName = peer.HostName?.toLowerCase() ?? "";
    const dnsLabel = peer.DNSName?.split(".")[0]?.toLowerCase() ?? "";
    if (!nameRe.test(hostName) && !nameRe.test(dnsLabel)) continue;

    const ip = peer.TailscaleIPs?.find((a) => !a.includes(":")) ?? peer.TailscaleIPs?.[0] ?? null;
    const connection: TailscalePeerInfo["connection"] = peer.CurAddr
      ? "Direct"
      : peer.Relay
        ? "DERP"
        : "Unknown";
    matches.push({
      online: Boolean(peer.Online),
      ip,
      dnsName: peer.DNSName ?? null,
      connection,
      relay: peer.Relay || null,
    });
  }

  // Prefer online peers first so stale ephemeral nodes never shadow a live VM
  matches.sort((a, b) => Number(b.online) - Number(a.online));
  if (matches.length === 0) {
    const names = Object.values(data.Peer ?? {}).map((p) => ({
      host: p.HostName,
      dns: p.DNSName,
      online: p.Online,
    }));
    debugLog("tailscale.no_match", { target: hostname, peers: names.slice(0, 20) });
  }
  return matches;
}

export async function getTailscalePeer(
  hostname: string,
  overrideBin?: string,
): Promise<TailscalePeerInfo | null> {
  const peers = await getTailscalePeers(hostname, overrideBin);
  return peers[0] ?? null;
}

export async function pingTailscalePeer(
  target: string,
  overrideBin?: string,
): Promise<number | null> {
  const bin = resolveTailscale(overrideBin);
  try {
    const proc = Bun.spawn([bin, "ping", "-c", "1", "--timeout=3s", target], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const out = await new Response(proc.stdout).text();
    const exit = await proc.exited;
    if (exit !== 0) return null;
    const match = out.match(/in\s+([\d.]+)\s*ms/i);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

export function checkTcpPort(host: string, port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}
