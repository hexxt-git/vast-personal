import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import { costPerTb, type VastClient, type VastOffer } from "../api/vast.ts";
import type { SearchFilters } from "../config/schema.ts";

type SortKey = "dph" | "bw" | "vram" | "disk";
const SORT_KEYS: SortKey[] = ["dph", "bw", "vram", "disk"];
const SORT_LABELS: Record<SortKey, string> = {
  dph: "$/hr",
  bw: "BW $/TB",
  vram: "VRAM",
  disk: "Disk Speed",
};

interface Props {
  vast: VastClient;
  filters: SearchFilters;
  favoriteIds: Set<number>;
  onUpdateFilters: (next: SearchFilters) => void;
  onLaunch: (offer: VastOffer) => void;
  onToggleFavorite: (machineId: number, label?: string) => void;
  onInputLockChange: (locked: boolean) => void;
  maxRows?: number;
  active: boolean;
}

export function SearchView({
  vast,
  filters,
  favoriteIds,
  onUpdateFilters,
  onLaunch,
  onToggleFavorite,
  onInputLockChange,
  maxRows = 14,
  active,
}: Props) {
  const [offers, setOffers] = useState<VastOffer[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState(0);
  const [sortBy, setSortBy] = useState<SortKey>("dph");
  const [editing, setEditing] = useState<"country" | "gpu" | "max_dph" | "min_disk" | null>(null);
  const [draft, setDraft] = useState("");

  useEffect(() => {
    onInputLockChange(editing !== null);
    return () => onInputLockChange(false);
  }, [editing, onInputLockChange]);

  const fetchOffers = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const rows = await vast.searchOffers(filters, 40);
      setOffers(rows);
      setSelected(0);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [vast, filters]);

  useEffect(() => {
    fetchOffers();
  }, [fetchOffers]);

  const sorted = useMemo(() => {
    const copy = [...offers];
    copy.sort((a, b) => {
      if (sortBy === "dph") return a.dph_total - b.dph_total;
      if (sortBy === "bw") {
        return a.inet_down_cost + a.inet_up_cost - (b.inet_down_cost + b.inet_up_cost);
      }
      if (sortBy === "vram") return b.gpu_ram - a.gpu_ram;
      return b.disk_bw - a.disk_bw;
    });
    return copy;
  }, [offers, sortBy]);

  useInput(
    (input, key) => {
      if (editing) {
        if (key.escape) {
          setEditing(null);
        } else if (key.return) {
          const val = draft.trim();
          if (editing === "country") onUpdateFilters({ ...filters, country: val.toUpperCase() });
          else if (editing === "gpu") onUpdateFilters({ ...filters, gpu: val });
          else if (editing === "max_dph") {
            const num = Number(val);
            if (num > 0) onUpdateFilters({ ...filters, max_dph: num });
          } else if (editing === "min_disk") {
            const num = Math.round(Number(val));
            if (num >= 20) onUpdateFilters({ ...filters, min_disk: num });
          }
          setEditing(null);
        } else if (key.backspace || key.delete) {
          setDraft((d) => d.slice(0, -1));
        } else if (input && !key.ctrl && !key.meta) {
          setDraft((d) => d + input);
        }
        return;
      }

      if (key.upArrow) setSelected((i) => Math.max(0, i - 1));
      else if (key.downArrow) setSelected((i) => Math.min(Math.max(0, sorted.length - 1), i + 1));
      else if (input === "r") fetchOffers();
      else if (input === "s") {
        setSortBy((cur) => SORT_KEYS[(SORT_KEYS.indexOf(cur) + 1) % SORT_KEYS.length]!);
      } else if (input === "c") {
        setDraft(filters.country);
        setEditing("country");
      } else if (input === "g") {
        setDraft(filters.gpu);
        setEditing("gpu");
      } else if (input === "p") {
        setDraft(String(filters.max_dph));
        setEditing("max_dph");
      } else if (input === "d") {
        setDraft(String(filters.min_disk));
        setEditing("min_disk");
      } else if (input === "v") {
        onUpdateFilters({ ...filters, verified: !filters.verified });
      } else if (input === "f" && sorted[selected]) {
        const o = sorted[selected]!;
        onToggleFavorite(o.machine_id, `${o.geolocation} ${o.gpu_name}`);
      } else if (key.return && sorted[selected]) {
        onLaunch(sorted[selected]!);
      }
    },
    { isActive: active },
  );

  const visibleStart = Math.max(0, Math.min(selected - Math.floor(maxRows / 2), Math.max(0, sorted.length - maxRows)));
  const visible = sorted.slice(visibleStart, visibleStart + maxRows);

  return (
    <Box flexDirection="column">
      <Box justifyContent="space-between">
        <Text bold>
          Search Offers{" "}
          <Text color="gray">
            (Country:{filters.country || "ANY"} GPU:{filters.gpu || "ANY"} Max:${filters.max_dph}
            /hr Disk≥{filters.min_disk}G Verified:{filters.verified ? "yes" : "no"} Sort:
            {SORT_LABELS[sortBy]})
          </Text>
        </Text>
      </Box>
      <Text color="gray">
        [Enter] Launch [f] Fav [s] Sort [c] Country [g] GPU [p] Max$/hr [d] Disk [v] Verified [r] Refresh
      </Text>

      {editing && (
        <Box marginTop={1}>
          <Text color="cyan">
            Set{" "}
            {editing === "country"
              ? "country/continent (e.g. EU, NA, FR,DE — blank for any)"
              : editing}{" "}
            (Enter to apply, Esc to cancel):{" "}
          </Text>
          <Text bold>{draft}_</Text>
        </Box>
      )}

      {error && <Text color="red">{error}</Text>}
      {loading && <Text color="yellow">Searching Vast.ai...</Text>}

      {!loading && sorted.length === 0 && !error && (
        <Text color="gray">No VM-enabled offers match your filters.</Text>
      )}

      {visible.length > 0 && (
        <Box flexDirection="column" marginTop={1} width="100%">
          <Box
            width="100%"
            borderStyle="single"
            borderTop={false}
            borderLeft={false}
            borderRight={false}
            borderColor="gray"
          >
            <Box width={4} />
            <Box width={10}>
              <Text color="gray">ID</Text>
            </Box>
            <Box flexGrow={2} minWidth={18} paddingRight={2}>
              <Text color="gray">GPU</Text>
            </Box>
            <Box width={8}>
              <Text color="gray">VRAM</Text>
            </Box>
            <Box flexGrow={2} minWidth={14} paddingRight={2}>
              <Text color="gray">LOCATION</Text>
            </Box>
            <Box width={10}>
              <Text color="gray">$/HR</Text>
            </Box>
            <Box width={15}>
              <Text color="gray">BW $/TB</Text>
            </Box>
            <Box width={12}>
              <Text color="gray">DISK MB/s</Text>
            </Box>
          </Box>
          {visible.map((o, idx) => {
            const realIdx = visibleStart + idx;
            const isSel = realIdx === selected;
            const star = favoriteIds.has(o.machine_id) ? "★" : " ";
            const vram = `${Math.round(o.gpu_ram / 1024)} GB`;
            const loc = o.geolocation || "-";
            const dph = `$${o.dph_total.toFixed(2)}`;
            const bw = `$${costPerTb(o.inet_down_cost).toFixed(1)} / $${costPerTb(o.inet_up_cost).toFixed(1)}`;
            const disk = `${Math.round(o.disk_bw)}`;
            const rowColor = isSel ? "cyan" : undefined;
            return (
              <Box key={o.id} width="100%">
                <Box width={4}>
                  <Text color={rowColor} bold={isSel}>
                    {isSel ? "▸" : " "} {star}
                  </Text>
                </Box>
                <Box width={10}>
                  <Text color={rowColor} bold={isSel}>
                    {o.machine_id}
                  </Text>
                </Box>
                <Box flexGrow={2} minWidth={18} paddingRight={2}>
                  <Text color={rowColor} bold={isSel} wrap="truncate-end">
                    {o.gpu_name}
                  </Text>
                </Box>
                <Box width={8}>
                  <Text color={rowColor} bold={isSel}>
                    {vram}
                  </Text>
                </Box>
                <Box flexGrow={2} minWidth={14} paddingRight={2}>
                  <Text color={rowColor} bold={isSel} wrap="truncate-end">
                    {loc}
                  </Text>
                </Box>
                <Box width={10}>
                  <Text color={rowColor} bold={isSel}>
                    {dph}
                  </Text>
                </Box>
                <Box width={15}>
                  <Text color={rowColor} bold={isSel}>
                    {bw}
                  </Text>
                </Box>
                <Box width={12}>
                  <Text color={rowColor} bold={isSel}>
                    {disk}
                  </Text>
                </Box>
              </Box>
            );
          })}
        </Box>
      )}
    </Box>
  );
}
