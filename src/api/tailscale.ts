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
  Peer?: Record<string, RawPeer>;
}

export async function getTailscalePeers(
  hostname: string,
  overrideBin?: string,
): Promise<TailscalePeerInfo[]> {
  const bin = resolveTailscale(overrideBin);
  try {
    const proc = Bun.spawn([bin, "status", "--json"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, errOut, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exit !== 0 || !out.trim()) {
      debugLog("tailscale.status_error", { bin, exit, stderr: errOut.trim().slice(0, 200) });
      return [];
    }

    const data = JSON.parse(out) as RawTailscaleStatus;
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
  } catch (e) {
    debugLog("tailscale.spawn_error", { bin, error: e instanceof Error ? e.message : String(e) });
    return [];
  }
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
