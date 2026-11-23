import { costPerTb, type VastClient, type VastOffer } from "./api/vast.ts";
import type { SearchFilters } from "./config/schema.ts";

/** How far past a target an offer may be and still count as a near miss. */
export const NEAR_MISS = {
  price: 1.4,
  disk: 0.6,
  bandwidth: 1.5,
} as const;

/** Numeric targets widened by the near-miss tolerances; country, GPU and verified stay strict. */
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

/** Matches plus offers missing exactly one target; one row per machine (fewest misses, then cheapest). */
export function classifyOffers(offers: VastOffer[], f: SearchFilters): RankedOffer[] {
  const out = new Map<number, RankedOffer>();
  for (const offer of offers) {
    const misses = missReasons(offer, f);
    if (misses.length > 1) continue;
    const prev = out.get(offer.machine_id);
    if (
      !prev ||
      misses.length < prev.misses.length ||
      (misses.length === prev.misses.length && offer.dph_total < prev.offer.dph_total)
    ) {
      out.set(offer.machine_id, { offer, misses });
    }
  }
  return [...out.values()];
}

export async function searchWithNearMisses(
  vast: VastClient,
  f: SearchFilters,
  limit = 80,
): Promise<RankedOffer[]> {
  return classifyOffers(await vast.searchOffers(relaxedFilters(f), limit), f);
}
