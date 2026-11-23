import type { SearchFilters } from "../config/schema.ts";
import { debugLog } from "../config/store.ts";

const VAST_API_ORIGIN = "https://console.vast.ai/api";

export const CONTINENT_COUNTRIES: Record<string, readonly string[]> = {
  EU: [
    "AL", "AD", "AT", "BY", "BE", "BA", "BG", "HR", "CY", "CZ",
    "DK", "EE", "FO", "FI", "FR", "DE", "GI", "GR", "GG", "HU",
    "IS", "IE", "IM", "IT", "JE", "XK", "LV", "LI", "LT", "LU",
    "MT", "MD", "MC", "ME", "NL", "MK", "NO", "PL", "PT", "RO",
    "RU", "SM", "RS", "SK", "SI", "ES", "SE", "CH", "UA", "GB",
    "VA",
  ],
  NA: [
    "AG", "BS", "BB", "BZ", "BM", "CA", "CR", "CU", "DM", "DO",
    "SV", "GL", "GD", "GT", "HT", "HN", "JM", "MX", "NI", "PA",
    "PR", "KN", "LC", "VC", "TT", "US", "VI",
  ],
  SA: [
    "AR", "BO", "BR", "CL", "CO", "EC", "FK", "GF", "GY", "PY",
    "PE", "SR", "UY", "VE",
  ],
  AS: [
    "AF", "AM", "AZ", "BH", "BD", "BT", "BN", "KH", "CN", "GE",
    "HK", "IN", "ID", "IR", "IQ", "IL", "JP", "JO", "KZ", "KW",
    "KG", "LA", "LB", "MO", "MY", "MV", "MN", "MM", "NP", "KP",
    "OM", "PK", "PS", "PH", "QA", "SA", "SG", "KR", "LK", "SY",
    "TW", "TJ", "TH", "TL", "TR", "TM", "AE", "UZ", "VN", "YE",
  ],
  AF: [
    "DZ", "AO", "BJ", "BW", "BF", "BI", "CV", "CM", "CF", "TD",
    "KM", "CG", "CD", "CI", "DJ", "EG", "GQ", "ER", "SZ", "ET",
    "GA", "GM", "GH", "GN", "GW", "KE", "LS", "LR", "LY", "MG",
    "MW", "ML", "MR", "MU", "MA", "MZ", "NA", "NE", "NG", "RW",
    "ST", "SN", "SC", "SL", "SO", "ZA", "SS", "SD", "TZ", "TG",
    "TN", "UG", "ZM", "ZW",
  ],
  OC: [
    "AU", "CK", "FJ", "PF", "GU", "KI", "MH", "FM", "NR", "NC",
    "NZ", "NU", "MP", "PW", "PG", "WS", "SB", "TK", "TO", "TV",
    "VU", "WF", "AS",
  ],
  AN: ["AQ"],
};

/**
 * Expands a comma-separated list of country and/or continent codes into ISO country codes.
 * Continent codes (EU, NA, SA, AS, AF, OC, AN) always take precedence over matching country codes.
 */
export function expandGeolocationFilter(input: string): string[] {
  const tokens = input
    .split(/[,\s]+/)
    .map((c) => c.trim().toUpperCase())
    .filter(Boolean);
  const out = new Set<string>();
  for (const token of tokens) {
    const continentCountries = CONTINENT_COUNTRIES[token];
    if (continentCountries) {
      for (const cc of continentCountries) out.add(cc);
    } else {
      out.add(token);
    }
  }
  return [...out];
}

export interface VastOffer {
  id: number;
  machine_id: number;
  gpu_name: string;
  num_gpus: number;
  gpu_ram: number; // MB
  disk_space: number; // GB
  disk_bw: number; // MB/s
  dph_total: number; // $/hr
  inet_down_cost: number; // $/GB
  inet_up_cost: number; // $/GB
  inet_down: number; // Mbps
  inet_up: number; // Mbps
  geolocation: string;
  verified: boolean;
  rentable: boolean;
  rented?: boolean;
  reliability?: number;
}

export interface VastInstance {
  id: number;
  machine_id: number;
  actual_status: string | null;
  cur_state?: string | null;
  intended_status?: string | null;
  status_msg?: string | null;
  gpu_name: string;
  num_gpus: number;
  dph_total: number;
  geolocation: string;
  start_date?: number | null;
  ssh_host?: string | null;
  ssh_port?: number | null;
  public_ipaddr?: string | null;
  label?: string | null;
  dph_base?: number | null;
  /** $/hr charged for the allocated disk, also while the instance is stopped. */
  storage_total_cost?: number | null;
  disk_space?: number | null;
  inet_up_billed?: number | null;
  inet_down_billed?: number | null;
}

export interface VastAccount {
  credit: number;
  balance: number;
}

export interface RentOfferParams {
  templateHashId: string;
  diskGb: number;
  env: Record<string, string>;
  onstart: string;
  label?: string;
}

export class VastClient {
  private readonly apiKey: string;

  constructor(apiKey: string) {
    this.apiKey = apiKey.trim().replace(/^Bearer\s+/i, "");
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    version: "v0" | "v1" = "v0",
  ): Promise<T> {
    let url = `${VAST_API_ORIGIN}/${version}${path}`;
    const headers = {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
    };
    const payload = body !== undefined ? JSON.stringify(body) : undefined;

    let res = await fetch(url, { method, headers, body: payload, redirect: "manual" });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (location) {
        const nextUrl = new URL(location, url);
        if (nextUrl.hostname === "vast.ai" || nextUrl.hostname.endsWith(".vast.ai")) {
          res = await fetch(nextUrl.toString(), { method, headers, body: payload });
        }
      }
    }

    const text = await res.text();
    if (!res.ok) {
      debugLog("vast.api_error", { method, path, status: res.status, body: text.slice(0, 500) });
      let detail = text.slice(0, 300);
      try {
        const parsed = JSON.parse(text) as { msg?: string; error?: string };
        if (parsed.msg) {
          detail = parsed.error ? `${parsed.error}: ${parsed.msg}` : parsed.msg;
        }
      } catch {
        // Keep raw text snippet
      }
      if (/no_such_ask|no longer available|not available|does not exist/i.test(detail)) {
        throw new Error(`Offer is no longer available (${detail}). Press [r] to refresh offers.`);
      }
      throw new Error(`Vast API ${method} ${path} failed (${res.status}): ${detail}`);
    }
    return text ? (JSON.parse(text) as T) : ({} as T);
  }

  async searchOffers(filters: SearchFilters, limit = 50): Promise<VastOffer[]> {
    const query: Record<string, unknown> = {
      type: "on-demand",
      rentable: { eq: true },
      vms_enabled: { eq: true },
      num_gpus: { eq: 1 },
      disk_space: { gte: filters.min_disk },
      dph_total: { lte: filters.max_dph },
      inet_down_cost: { lte: filters.max_down_tb / 1000 },
      inet_up_cost: { lte: filters.max_up_tb / 1000 },
      order: [["dph_total", "asc"]],
      limit,
    };
    if (filters.verified) {
      query.verified = { eq: true };
    }
    if (filters.country.trim()) {
      const codes = expandGeolocationFilter(filters.country);
      if (codes.length > 0) query.geolocation = { in: codes };
    }
    if (filters.gpu.trim()) {
      query.gpu_name = { eq: filters.gpu.trim().replace(/\s+/g, "_") };
    }
    const data = await this.request<{ offers?: VastOffer[] }>("POST", "/bundles/", query);
    return data.offers ?? [];
  }

  async getOffersForMachines(machineIds: number[]): Promise<VastOffer[]> {
    if (machineIds.length === 0) return [];
    const data = await this.request<{ offers?: VastOffer[] }>("POST", "/bundles/", {
      type: "on-demand",
      vms_enabled: { eq: true },
      machine_id: { in: machineIds },
      limit: Math.max(50, machineIds.length * 4),
    });
    return data.offers ?? [];
  }

  async rentOffer(offerId: number, params: RentOfferParams): Promise<number> {
    const payload = {
      template_hash_id: params.templateHashId,
      vm: true,
      disk: params.diskGb,
      target_state: "running",
      cancel_unavail: true,
      label: params.label ?? "vast-personal",
      env: params.env,
      onstart: params.onstart,
    };
    debugLog("vast.rentOffer.request", {
      offerId,
      template_hash_id: payload.template_hash_id,
      vm: payload.vm,
      disk: payload.disk,
      target_state: payload.target_state,
      cancel_unavail: payload.cancel_unavail,
      env_keys: Object.keys(params.env),
      onstart_bytes: params.onstart.length,
    });
    const data = await this.request<{ success?: boolean; new_contract?: number; msg?: string }>(
      "PUT",
      `/asks/${offerId}/`,
      payload,
    );
    debugLog("vast.rentOffer.response", { offerId, response: data });
    if (!data.new_contract) {
      throw new Error(`Vast rent failed: ${data.msg || JSON.stringify(data)}`);
    }
    return data.new_contract;
  }

  /** Resolves null only when Vast reports the instance as gone; transport/API errors throw. */
  async getInstance(id: number): Promise<VastInstance | null> {
    const data = await this.request<{ instances?: VastInstance }>("GET", `/instances/${id}/`);
    return data.instances ?? null;
  }

  async getAccount(): Promise<VastAccount> {
    const data = await this.request<{ credit?: number; balance?: number }>("GET", "/users/current/");
    return { credit: Number(data.credit ?? 0), balance: Number(data.balance ?? 0) };
  }

  async listInstances(): Promise<VastInstance[]> {
    const data = await this.request<{ instances?: VastInstance[] }>(
      "GET",
      "/instances/",
      undefined,
      "v1",
    );
    return data.instances ?? [];
  }

  async stopInstance(id: number): Promise<void> {
    await this.request("PUT", `/instances/${id}/`, { state: "stopped" });
  }

  async startInstance(id: number): Promise<void> {
    await this.request("PUT", `/instances/${id}/`, { state: "running" });
  }

  async destroyInstance(id: number): Promise<void> {
    await this.request("DELETE", `/instances/${id}/`);
  }

  async getInstanceLogs(id: number, tail = 80): Promise<string | null> {
    const data = await this.request<{ result_url?: string; success?: boolean }>(
      "PUT",
      `/instances/request_logs/${id}/`,
      { tail: String(tail) },
    );
    if (!data.result_url) return null;
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      const res = await fetch(data.result_url).catch(() => null);
      if (res?.ok) {
        const text = await res.text();
        if (text.trim()) return text;
      }
    }
    return null;
  }
}

export function costPerTb(costPerGb: number): number {
  return costPerGb * 1000;
}
