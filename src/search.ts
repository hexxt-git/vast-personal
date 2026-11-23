import { costPerTb, type VastClient, type VastOffer } from "./api/vast.ts";
import type { SearchFilters } from "./config/schema.ts";

/** How far past a target an offer may be and still count as a near miss. */
export const NEAR_MISS = {
  price: 1.2,
  disk: 0.8,
  bandwidth: 1.25,
} as const;

/** Numeric targets widened by the near-miss tolerances; country, GPU and verified stay as-is. */
export function relaxedFilters(f: SearchFilters): SearchFilters {
  return {
    ...f,
    max_dph: f.max_dph * NEAR_MISS.price,
    min_disk: Math.max(20, Math.floor(f.min_disk * NEAR_MISS.disk)),
    max_down_tb: f.max_down_tb * NEAR_MISS.bandwidth,
    max_up_tb: f.max_up_tb * NEAR_MISS.bandwidth,
  };
}

/** Short reasons an offer misses the numeric targets; empty when it meets them all. */
export function missReasons(o: VastOffer, f: SearchFilters): string[] {
  const out: string[] = [];
  if (o.dph_total > f.max_dph) out.push(`+$${(o.dph_total - f.max_dph).toFixed(2)}/hr`);
  if (o.disk_space < f.min_disk) out.push(`disk ${Math.floor(o.disk_space)}G`);
  const down = costPerTb(o.inet_down_cost);
  const up = costPerTb(o.inet_up_cost);
  if (down > f.max_down_tb) out.push(`down $${down.toFixed(1)}/TB`);
  if (up > f.max_up_tb) out.push(`up $${up.toFixed(1)}/TB`);
  return out;
}

export interface RankedOffer {
  offer: VastOffer;
  /** Empty for a full match; one entry for a near miss. */
  misses: string[];
}

/**
 * Merges three result sets into matches plus offers missing exactly one target. Vast's
 * `verified` query filter doesn't correspond to any field on the returned offer, so
 * "unverified" is inferred from which query an offer came back in.
 */
export function classifyOffers(
  strict: VastOffer[],
  relaxed: VastOffer[],
  relaxedUnverified: VastOffer[],
  f: SearchFilters,
): RankedOffer[] {
  // Keyed by machine: the queries can return different offer ids for the same machine.
  const out = new Map<number, RankedOffer>();
  const add = (r: RankedOffer) => {
    const prev = out.get(r.offer.machine_id);
    if (
      !prev ||
      r.misses.length < prev.misses.length ||
      (r.misses.length === prev.misses.length && r.offer.dph_total < prev.offer.dph_total)
    ) {
      out.set(r.offer.machine_id, r);
    }
  };
  for (const offer of strict) add({ offer, misses: [] });
  const passesVerified = new Set(relaxed.map((o) => o.id));
  for (const offer of [...relaxed, ...relaxedUnverified]) {
    const misses = missReasons(offer, f);
    if (f.verified && !passesVerified.has(offer.id)) misses.push("unverified");
    // An offer can also be missing from the strict results simply because of the result limit.
    if (misses.length <= 1) add({ offer, misses });
  }
  return [...out.values()];
}

export async function searchWithNearMisses(
  vast: VastClient,
  f: SearchFilters,
  limit = 40,
): Promise<RankedOffer[]> {
  const relaxed = relaxedFilters(f);
  const [strict, near, nearUnverified] = await Promise.all([
    vast.searchOffers(f, limit),
    vast.searchOffers(relaxed, limit),
    f.verified ? vast.searchOffers({ ...relaxed, verified: false }, limit) : Promise.resolve([]),
  ]);
  return classifyOffers(strict, near, nearUnverified, f);
}
