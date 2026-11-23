import type { SyncInfo, SyncRun } from "./api/agent.ts";
import { formatBytes, formatDuration } from "./lifecycle.ts";

/** restic emits nanosecond fractions, which Date.parse rejects in some engines. */
export function parseResticTime(iso: string): number | null {
  const ms = Date.parse(iso.replace(/(\.\d{3})\d+/, "$1"));
  return Number.isFinite(ms) ? ms : null;
}

/** Local wall-clock time; includes the date when it isn't today. */
export function formatClock(ms: number, nowMs = Date.now()): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  if (new Date(nowMs).toDateString() === d.toDateString()) return time;
  return `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
}

/** Converts a VM-clock epoch (seconds) into a local epoch (ms), cancelling clock skew. */
export function vmToLocalMs(vmTs: number, vmNow: number | undefined, localNowMs = Date.now()): number {
  return vmNow == null ? vmTs * 1000 : localNowMs - (vmNow - vmTs) * 1000;
}

export function nextSyncText(sync: SyncInfo, vmNow: number | undefined): string {
  const now = vmNow ?? Date.now() / 1000;
  if (!sync.enabled) return "sync starts after the initial restore";
  if (sync.running) {
    return `syncing now (${sync.running.trigger}, ${formatDuration(Math.max(0, Math.round(now - sync.running.started_at)))})`;
  }
  if (sync.next_at == null) return "first sync pending";
  const wait = Math.max(0, Math.round(sync.next_at - now));
  return wait === 0 ? "next sync due now" : `next sync in ${formatDuration(wait)}`;
}

export interface RunRow {
  when: string;
  trigger: string;
  ok: boolean;
  detail: string;
}

export function runRow(run: SyncRun, vmNow: number | undefined, localNowMs = Date.now()): RunRow {
  const when = formatClock(vmToLocalMs(run.finished_at ?? run.started_at, vmNow, localNowMs), localNowMs);
  if (!run.ok) {
    return { when, trigger: run.trigger, ok: false, detail: `exit ${run.exit_code ?? "?"}: ${run.error ?? "unknown error"}` };
  }
  const parts: string[] = [];
  if (run.data_added != null) parts.push(`+${formatBytes(run.data_added)}`);
  if (run.files_new != null) parts.push(`${run.files_new} new / ${run.files_changed ?? 0} changed`);
  if (run.duration != null) parts.push(formatDuration(Math.round(run.duration)));
  if (run.snapshot_id) parts.push(run.snapshot_id.slice(0, 8));
  if (run.warning) parts.push(`warning: ${run.warning}`);
  return { when, trigger: run.trigger, ok: true, detail: parts.join(" · ") };
}

/** "5m ago", "3h ago", "4d ago". */
export function formatAgo(ms: number, nowMs = Date.now()): string {
  const s = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
