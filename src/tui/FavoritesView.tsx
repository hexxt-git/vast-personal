import React, { useCallback, useEffect, useState } from "react";
import { Box, Text, useInput } from "ink";
import { costPerTb, type VastClient, type VastOffer } from "../api/vast.ts";
import type { Favorite } from "../config/schema.ts";

interface Props {
  vast: VastClient;
  favorites: Favorite[];
  onLaunch: (offer: VastOffer) => void;
  onToggleFavorite: (machineId: number, label?: string) => void;
  onInputLockChange: (locked: boolean) => void;
  active: boolean;
}

export function FavoritesView({
  vast,
  favorites,
  onLaunch,
  onToggleFavorite,
  onInputLockChange,
  active,
}: Props) {
  const [offersByMachine, setOffersByMachine] = useState<Map<number, VastOffer>>(new Map());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState(0);
  const [adding, setAdding] = useState(false);
  const [inputVal, setInputVal] = useState("");

  useEffect(() => {
    onInputLockChange(adding);
    return () => onInputLockChange(false);
  }, [adding, onInputLockChange]);

  const refresh = useCallback(async () => {
    if (favorites.length === 0) {
      setOffersByMachine(new Map());
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const offers = await vast.getOffersForMachines(favorites.map((f) => f.machine_id));
      const map = new Map<number, VastOffer>();
      for (const o of offers) {
        const prev = map.get(o.machine_id);
        if (!prev || (!prev.rentable && o.rentable)) map.set(o.machine_id, o);
      }
      setOffersByMachine(map);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [vast, favorites]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useInput(
    (input, key) => {
      if (adding) {
        if (key.escape) {
          setAdding(false);
          setInputVal("");
        } else if (key.return) {
          const id = Number(inputVal.trim());
          if (Number.isInteger(id) && id > 0) {
            onToggleFavorite(id, `m:${id}`);
          }
          setAdding(false);
          setInputVal("");
        } else if (key.backspace || key.delete) {
          setInputVal((v) => v.slice(0, -1));
        } else if (/^\d$/.test(input)) {
          setInputVal((v) => v + input);
        }
        return;
      }

      if (key.upArrow) setSelected((i) => Math.max(0, i - 1));
      else if (key.downArrow) setSelected((i) => Math.min(Math.max(0, favorites.length - 1), i + 1));
      else if (input === "r") refresh();
      else if (input === "a") setAdding(true);
      else if (input === "f" && favorites[selected]) {
        onToggleFavorite(favorites[selected]!.machine_id);
        setSelected((i) => Math.max(0, i - 1));
      } else if (key.return && favorites[selected]) {
        const offer = offersByMachine.get(favorites[selected]!.machine_id);
        if (offer?.rentable) onLaunch(offer);
      }
    },
    { isActive: active },
  );

  return (
    <Box flexDirection="column">
      <Box justifyContent="space-between" marginBottom={1}>
        <Text bold>Favorite Machines</Text>
        <Text color="gray">
          {loading ? "Refreshing..." : "[Enter] Launch  [f] Remove  [a] Add ID  [r] Refresh"}
        </Text>
      </Box>

      {adding && (
        <Box marginBottom={1}>
          <Text color="cyan">Add Machine ID (Enter to save, Esc to cancel): </Text>
          <Text bold>{inputVal}_</Text>
        </Box>
      )}

      {error && <Text color="red">{error}</Text>}

      {favorites.length === 0 ? (
        <Text color="gray">
          No favorites yet. Press [a] to add a machine ID or press [f] on any host in [2] Search.
        </Text>
      ) : (
        <Box flexDirection="column" width="100%">
          <Box
            width="100%"
            borderStyle="single"
            borderTop={false}
            borderLeft={false}
            borderRight={false}
            borderColor="gray"
            marginBottom={0}
          >
            <Box width={3} />
            <Box width={10}>
              <Text color="gray">ID</Text>
            </Box>
            <Box width={12}>
              <Text color="gray">STATUS</Text>
            </Box>
            <Box flexGrow={2} minWidth={18} paddingRight={2}>
              <Text color="gray">GPU</Text>
            </Box>
            <Box flexGrow={2} minWidth={14} paddingRight={2}>
              <Text color="gray">LOCATION</Text>
            </Box>
            <Box width={10}>
              <Text color="gray">$/HR</Text>
            </Box>
            <Box width={16}>
              <Text color="gray">DOWN/UP $/TB</Text>
            </Box>
          </Box>
          {favorites.map((fav, idx) => {
            const offer = offersByMachine.get(fav.machine_id);
            const status = !offer ? "Offline" : offer.rentable ? "Available" : "Rented";
            const statusColor =
              status === "Available" ? "green" : status === "Rented" ? "yellow" : "red";
            const isSel = idx === selected;
            const gpu = offer?.gpu_name || fav.label || "-";
            const loc = offer?.geolocation || "-";
            const price = offer ? `$${offer.dph_total.toFixed(2)}` : "-";
            const bw = offer
              ? `$${costPerTb(offer.inet_down_cost).toFixed(1)} / $${costPerTb(offer.inet_up_cost).toFixed(1)}`
              : "-";
            return (
              <Box key={fav.machine_id} width="100%">
                <Box width={3}>
                  <Text color={isSel ? "cyan" : undefined} bold={isSel}>
                    {isSel ? "▸" : " "}
                  </Text>
                </Box>
                <Box width={10}>
                  <Text color={isSel ? "cyan" : undefined} bold={isSel}>
                    {fav.machine_id}
                  </Text>
                </Box>
                <Box width={12}>
                  <Text color={statusColor} bold={isSel}>
                    {status}
                  </Text>
                </Box>
                <Box flexGrow={2} minWidth={18} paddingRight={2}>
                  <Text color={isSel ? "cyan" : undefined} bold={isSel} wrap="truncate-end">
                    {gpu}
                  </Text>
                </Box>
                <Box flexGrow={2} minWidth={14} paddingRight={2}>
                  <Text color={isSel ? "cyan" : undefined} bold={isSel} wrap="truncate-end">
                    {loc}
                  </Text>
                </Box>
                <Box width={10}>
                  <Text color={isSel ? "cyan" : undefined} bold={isSel}>
                    {price}
                  </Text>
                </Box>
                <Box width={16}>
                  <Text color={isSel ? "cyan" : undefined} bold={isSel}>
                    {bw}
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
