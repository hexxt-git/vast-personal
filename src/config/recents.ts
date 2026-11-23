import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { VastOffer } from "../api/vast.ts";
import { configPaths } from "./store.ts";

const MAX_RECENTS = 20;

export const RecentMachineSchema = z.object({
  machine_id: z.number().int().positive(),
  gpu_name: z.string().default(""),
  geolocation: z.string().default(""),
  /** $/hr paid on the last rental. */
  dph_total: z.number().nullable().default(null),
  /** ISO time of the last rental; null for entries migrated from favorites. */
  last_used_at: z.string().nullable().default(null),
  sessions: z.number().int().nonnegative().default(0),
});

export type RecentMachine = z.infer<typeof RecentMachineSchema>;

function recentsFile(): string {
  return join(configPaths().dir, "recent-machines.json");
}

export function loadRecentMachines(): RecentMachine[] {
  const file = recentsFile();
  if (!existsSync(file)) return [];
  try {
    const parsed = z.array(RecentMachineSchema).safeParse(JSON.parse(readFileSync(file, "utf8")));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

function saveRecentMachines(list: RecentMachine[]): void {
  const file = recentsFile();
  mkdirSync(configPaths().dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(list.slice(0, MAX_RECENTS), null, 2) + "\n", "utf8");
  renameSync(tmp, file);
}

/** Moves the machine to the top of the list (newest first). */
export function recordRecentMachine(offer: VastOffer, at = new Date()): RecentMachine[] {
  const list = loadRecentMachines();
  const prev = list.find((m) => m.machine_id === offer.machine_id);
  const entry: RecentMachine = {
    machine_id: offer.machine_id,
    gpu_name: offer.gpu_name || prev?.gpu_name || "",
    geolocation: offer.geolocation || prev?.geolocation || "",
    dph_total: Number.isFinite(offer.dph_total) ? offer.dph_total : (prev?.dph_total ?? null),
    last_used_at: at.toISOString(),
    sessions: (prev?.sessions ?? 0) + 1,
  };
  const next = [entry, ...list.filter((m) => m.machine_id !== offer.machine_id)];
  saveRecentMachines(next);
  return next;
}

export function forgetRecentMachine(machineId: number): RecentMachine[] {
  const next = loadRecentMachines().filter((m) => m.machine_id !== machineId);
  saveRecentMachines(next);
  return next;
}

/** One-time import of the old `[[favorites]]` list so those machines aren't lost. */
export function migrateFavorites(favorites: { machine_id: number; label?: string }[]): void {
  if (favorites.length === 0 || existsSync(recentsFile())) return;
  saveRecentMachines(
    favorites.map((f) => RecentMachineSchema.parse({ machine_id: f.machine_id, gpu_name: f.label ?? "" })),
  );
}
