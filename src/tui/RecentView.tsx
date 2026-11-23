import React, { useCallback, useEffect, useState } from "react";
import { Box, Text, useInput } from "ink";
import { costPerTb, type VastClient, type VastOffer } from "../api/vast.ts";
import { forgetRecentMachine, loadRecentMachines, type RecentMachine } from "../config/recents.ts";
import { formatAgo } from "../syncView.ts";

interface Props {
  vast: VastClient;
  maxDph: number;
  onLaunch: (offer: VastOffer) => void;
  active: boolean;
}

export function RecentView({ vast, maxDph, onLaunch, active }: Props) {
  const [recents, setRecents] = useState<RecentMachine[]>(() => loadRecentMachines());
  const [offersByMachine, setOffersByMachine] = useState<Map<number, VastOffer>>(new Map());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState(0);

  const refresh = useCallback(async () => {
    const list = loadRecentMachines();
    setRecents(list);
    if (list.length === 0) {
      setOffersByMachine(new Map());
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const offers = await vast.getOffersForMachines(list.map((r) => r.machine_id));
      const map = new Map<number, VastOffer>();
      for (const o of offers) {
        const prev = map.get(o.machine_id);
        if (!prev || (!prev.rentable && o.rentable) || (prev.rentable === o.rentable && o.dph_total < prev.dph_total)) {
          map.set(o.machine_id, o);
        }
      }
      setOffersByMachine(map);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [vast]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useInput(
    (input, key) => {
      const cur = recents[selected];
      if (key.upArrow) setSelected((i) => Math.max(0, i - 1));
      else if (key.downArrow) setSelected((i) => Math.min(Math.max(0, recents.length - 1), i + 1));
      else if (input === "r") refresh();
      else if (input === "x" && cur) {
        setRecents(forgetRecentMachine(cur.machine_id));
        setSelected((i) => Math.max(0, Math.min(i, recents.length - 2)));
      } else if (key.return && cur) {
        const offer = offersByMachine.get(cur.machine_id);
        if (offer?.rentable) onLaunch(offer);
        else setError(`Machine ${cur.machine_id} is not rentable right now.`);
      }
    },
    { isActive: active },
  );

  const col = (w: number, text: string, color?: string, bold?: boolean) => (
    <Box width={w} paddingRight={1}>
      <Text color={color} bold={bold} wrap="truncate-end">
        {text}
      </Text>
    </Box>
  );

  return (
    <Box flexDirection="column">
      <Box justifyContent="space-between" marginBottom={1}>
        <Text bold>Recent Machines</Text>
        <Text color="gray">{loading ? "Refreshing..." : "[Enter] Launch  [x] Forget  [r] Refresh"}</Text>
      </Box>

      {error && <Text color="red">{error}</Text>}

      {recents.length === 0 ? (
        <Text color="gray">No machines rented yet. Machines you rent from [2] Search show up here.</Text>
      ) : (
        <Box flexDirection="column" width="100%">
          <Box borderStyle="single" borderTop={false} borderLeft={false} borderRight={false} borderColor="gray">
            <Box width={2} />
            {col(9, "MACHINE", "gray")}
            {col(11, "STATUS", "gray")}
            {col(18, "GPU", "gray")}
            {col(8, "LOC", "gray")}
            {col(20, "$/HR NOW (LAST)", "gray")}
            {col(14, "BW $/TB", "gray")}
            {col(14, "LAST USED", "gray")}
            {col(6, "USES", "gray")}
          </Box>
          {recents.map((r, idx) => {
            const offer = offersByMachine.get(r.machine_id);
            const status = loading && !offer ? "…" : !offer ? "Offline" : offer.rentable ? "Available" : "Rented";
            const statusColor = status === "Available" ? "green" : status === "Rented" ? "yellow" : "red";
            const isSel = idx === selected;
            const c = isSel ? "cyan" : undefined;
            const now = offer ? offer.dph_total : null;
            const priceText =
              now == null
                ? r.dph_total != null
                  ? `- ($${r.dph_total.toFixed(2)})`
                  : "-"
                : `$${now.toFixed(2)}${r.dph_total != null ? ` ($${r.dph_total.toFixed(2)})` : ""}`;
            const priceColor = now != null && now > maxDph ? "yellow" : c;
            return (
              <Box key={r.machine_id}>
                <Box width={2}>
                  <Text color={c} bold={isSel}>
                    {isSel ? "▸" : " "}
                  </Text>
                </Box>
                {col(9, String(r.machine_id), c, isSel)}
                {col(11, status, statusColor, isSel)}
                {col(18, offer?.gpu_name || r.gpu_name || "-", c, isSel)}
                {col(8, offer?.geolocation || r.geolocation || "-", c, isSel)}
                {col(20, priceText, priceColor, isSel)}
                {col(
                  14,
                  offer
                    ? `${costPerTb(offer.inet_down_cost).toFixed(1)}/${costPerTb(offer.inet_up_cost).toFixed(1)}`
                    : "-",
                  c,
                  isSel,
                )}
                {col(14, r.last_used_at ? formatAgo(Date.parse(r.last_used_at)) : "never", c, isSel)}
                {col(6, String(r.sessions), c, isSel)}
              </Box>
            );
          })}
          <Box marginTop={1}>
            <Text color="gray">
              Yellow price = above your max ${maxDph.toFixed(2)}/hr. `vast-personal up` picks the first available
              recent machine within that limit.
            </Text>
          </Box>
        </Box>
      )}
    </Box>
  );
}
