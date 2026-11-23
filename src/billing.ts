import type { SessionState } from "./config/schema.ts";
import type { VastInstance } from "./api/vast.ts";

export interface Burn {
  /** $/hr being charged right now. */
  perHour: number;
  kind: "compute" | "storage";
}

function num(v: number | null | undefined): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function isStopped(instance: VastInstance): boolean {
  const intended = instance.intended_status?.toLowerCase();
  const actual = instance.actual_status?.toLowerCase();
  return intended === "stopped" && actual !== "running";
}

/** A stopped instance only pays for its disk; otherwise dph_total already includes storage. */
export function currentBurn(instance: VastInstance): Burn {
  if (isStopped(instance)) return { perHour: num(instance.storage_total_cost), kind: "storage" };
  return { perHour: num(instance.dph_total), kind: "compute" };
}

export function totalBurn(instances: VastInstance[]): number {
  return instances.reduce((sum, i) => sum + currentBurn(i).perHour, 0);
}

/**
 * Credit consumed since the session started, as billed by Vast. Lags Vast's billing interval and
 * is meaningless after a mid-session top-up, so negative values come back as null.
 */
export function billedSpend(state: SessionState | null, credit: number | null): number | null {
  if (state?.credit_at_start == null || credit == null) return null;
  const spent = state.credit_at_start - credit;
  return spent >= 0 ? spent : null;
}

/** Hours of credit left at the given burn; null when nothing is billing. */
export function runwayHours(credit: number, perHour: number): number | null {
  if (perHour <= 0) return null;
  return Math.max(0, credit) / perHour;
}

export function formatRunway(hours: number | null): string {
  if (hours == null) return "no active charges";
  if (hours >= 48) return `≈ ${Math.floor(hours / 24)}d left`;
  if (hours >= 1) return `≈ ${hours.toFixed(1)}h left`;
  return `≈ ${Math.round(hours * 60)}m left`;
}

export type RunwayLevel = "ok" | "low" | "critical";

export function runwayLevel(hours: number | null): RunwayLevel {
  if (hours == null || hours >= 2) return "ok";
  return hours >= 0.5 ? "low" : "critical";
}

export function formatRate(perHour: number): string {
  return perHour > 0 && perHour < 0.01 ? `$${perHour.toFixed(4)}/hr` : `$${perHour.toFixed(2)}/hr`;
}

export interface MoneySummary {
  rate: string;
  session: string | null;
  credit: string | null;
  level: RunwayLevel;
}

/**
 * Pieces of the "Cost:" line. Runway counts every instance on the account, since all of them
 * draw from the same credit.
 */
export function moneySummary(p: {
  burn: Burn | null;
  estimatedCost: number;
  billedSpend: number | null;
  credit: number | null;
  othersBurn: number;
}): MoneySummary {
  const rate = p.burn
    ? p.burn.kind === "storage"
      ? `${formatRate(p.burn.perHour)} now (stopped: disk only)`
      : `${formatRate(p.burn.perHour)} now`
    : "nothing billing";
  // Vast deducts credit in arrears, so a fresh session reads $0.00 billed for a while.
  const session = p.burn
    ? p.billedSpend != null && p.billedSpend >= 0.005
      ? `session $${p.billedSpend.toFixed(2)} billed (est. $${p.estimatedCost.toFixed(2)})`
      : `session est. $${p.estimatedCost.toFixed(2)}`
    : null;
  if (p.credit == null) return { rate, session, credit: null, level: "ok" };
  const hours = runwayHours(p.credit, (p.burn?.perHour ?? 0) + p.othersBurn);
  return {
    rate,
    session,
    credit: hours == null ? `credit $${p.credit.toFixed(2)}` : `credit $${p.credit.toFixed(2)} ${formatRunway(hours)}`,
    level: runwayLevel(hours),
  };
}

export function moneyLine(m: MoneySummary): string {
  return [m.rate, m.session, m.credit ?? "credit unavailable"].filter(Boolean).join(" · ");
}
