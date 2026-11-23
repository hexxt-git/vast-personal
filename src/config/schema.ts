import { z } from "zod";

export const DEFAULT_TEMPLATE_HASH_ID = "f9bb9652ab48da78a288dc982035ccb4";

export const FavoriteSchema = z.object({
  machine_id: z.number().int().positive(),
  label: z.string().default(""),
});

export const SearchFiltersSchema = z.object({
  country: z.string().default("FR"),
  gpu: z.string().default(""),
  min_disk: z.number().min(10).default(80),
  verified: z.boolean().default(true),
  max_dph: z.number().positive().default(1.5),
  max_down_tb: z.number().nonnegative().default(10),
  max_up_tb: z.number().nonnegative().default(10),
});

export const PathsSchema = z.object({
  moonlight: z.string().optional(),
  tailscale: z.string().optional(),
});

export const ConfigSchema = z.object({
  template_hash_id: z.string().default(DEFAULT_TEMPLATE_HASH_ID),
  hostname: z.string().default("vast-gpu"),
  host_override: z.string().optional(),
  agent_port: z.number().int().min(1).max(65535).default(47999),
  disk_gb: z.number().int().min(20).default(80),
  teardown_seconds: z.number().int().min(0).default(60),
  paths: PathsSchema.default({}),
  filters: SearchFiltersSchema.default({}),
  favorites: z.array(FavoriteSchema).default([]),
});

export const SecretsSchema = z.object({
  VAST_API_KEY: z.string().min(1, "VAST_API_KEY is required"),
  TS_AUTHKEY: z.string().default(""),
  AWS_ACCESS_KEY_ID: z.string().min(1, "AWS_ACCESS_KEY_ID is required"),
  AWS_SECRET_ACCESS_KEY: z.string().min(1, "AWS_SECRET_ACCESS_KEY is required"),
  RESTIC_REPOSITORY: z.string().min(1, "RESTIC_REPOSITORY is required"),
  RESTIC_PASSWORD: z.string().min(1, "RESTIC_PASSWORD is required"),
});

export const SessionStateSchema = z.object({
  instance_id: z.number().int().positive(),
  machine_id: z.number().int().optional(),
  agent_token: z.string().min(1),
  agent_host: z.string().optional(),
  started_at: z.string(),
  provisioned: z.boolean().optional(),
});

export type Favorite = z.infer<typeof FavoriteSchema>;
export type SearchFilters = z.infer<typeof SearchFiltersSchema>;
export type Config = z.infer<typeof ConfigSchema>;
export type Secrets = z.infer<typeof SecretsSchema>;
export type SessionState = z.infer<typeof SessionStateSchema>;
