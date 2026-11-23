import React, { useCallback, useEffect, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { VastAccount, VastClient } from "../api/vast.ts";
import type { Config } from "../config/schema.ts";
import { formatRate, formatRunway, runwayHours, runwayLevel, totalBurn } from "../billing.ts";
import {
  destroyInstanceById,
  formatDuration,
  isStoppedInstance,
  listAccountInstances,
  type AccountInstance,
} from "../lifecycle.ts";

const LEVEL_COLOR = { ok: "green", low: "yellow", critical: "red" } as const;

interface Props {
  vast: VastClient;
  cfg: Config;
  onInputLockChange: (locked: boolean) => void;
  active: boolean;
}

type Confirm = { action: "destroy" | "force_destroy" | "stop"; item: AccountInstance };

export function AccountView({ vast, cfg, onInputLockChange, active }: Props) {
  const [account, setAccount] = useState<VastAccount | null>(null);
  const [items, setItems] = useState<AccountInstance[] | null>(null);
  const [cursor, setCursor] = useState(0);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    onInputLockChange(busy !== null || confirm !== null);
    return () => onInputLockChange(false);
  }, [busy, confirm, onInputLockChange]);

  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const [acct, list] = await Promise.all([
        vast.getAccount().catch(() => null),
        listAccountInstances(vast),
      ]);
      if (mine !== seq.current) return;
      setAccount(acct);
      setItems(list);
      setCursor((c) => Math.min(c, Math.max(0, list.length - 1)));
    } catch (e) {
      if (mine === seq.current) setError(e instanceof Error ? e.message : String(e));
    }
  }, [vast]);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 10_000);
    return () => {
      clearInterval(timer);
      seq.current++;
    };
  }, [refresh]);

  const run = (label: string, task: () => Promise<string>) => {
    setBusy(label);
    setMessage(null);
    setError(null);
    task()
      .then((msg) => setMessage(msg))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => {
        setBusy(null);
        void refresh();
      });
  };

  useInput(
    (input, key) => {
      if (busy) return;
      if (confirm) {
        if (input.toLowerCase() === "y") {
          const { action, item } = confirm;
          setConfirm(null);
          const id = item.instance.id;
          if (action === "stop") {
            run(`Stopping #${id}...`, async () => {
              await vast.stopInstance(id);
              return `Instance #${id} stopped (disk retained, storage still billed).`;
            });
          } else {
            run(`Destroying #${id}...`, async () => {
              const res = await destroyInstanceById(vast, cfg, id, {
                force: action === "force_destroy",
                onLog: (m) => setBusy(m),
              });
              return `Instance #${id} ${res.backedUp ? "backed up and " : ""}destroyed.`;
            });
          }
        } else if (input.toLowerCase() === "n" || key.escape) {
          setConfirm(null);
        }
        return;
      }
      const item = items?.[cursor];
      if (key.upArrow) setCursor((c) => Math.max(0, c - 1));
      else if (key.downArrow) setCursor((c) => Math.min((items?.length ?? 1) - 1, c + 1));
      else if (input === "r") void refresh();
      else if (!item) return;
      else if (input === "x") {
        if (isStoppedInstance(item.instance)) setError(`#${item.instance.id} is already stopped.`);
        else setConfirm({ action: "stop", item });
      } else if (input === "s") {
        if (!isStoppedInstance(item.instance)) {
          setError(`#${item.instance.id} is not stopped.`);
        } else if (item.tracked) {
          setError("Start the tracked VM from [3] Active VM ([s]) so it waits for boot and reconnects.");
        } else {
          run(`Starting #${item.instance.id}...`, async () => {
            await vast.startInstance(item.instance.id);
            return `Start requested for #${item.instance.id}.`;
          });
        }
      } else if (input === "d") {
        // An untracked instance has no agent token, so a backup is impossible.
        setConfirm({ action: item.tracked ? "destroy" : "force_destroy", item });
      } else if (input === "D") {
        setConfirm({ action: "force_destroy", item });
      }
    },
    { isActive: active },
  );

  if (!items) return <Text color="gray">Loading account...</Text>;

  const burn = totalBurn(items.map((i) => i.instance));
  const hours = account ? runwayHours(account.credit, burn) : null;
  const now = Date.now() / 1000;

  return (
    <Box flexDirection="column">
      <Text bold color="cyan">
        Vast.ai account
      </Text>
      <Box marginTop={1} flexDirection="column">
        {account ? (
          <Text>
            Credit: <Text bold color={LEVEL_COLOR[runwayLevel(hours)]}>${account.credit.toFixed(2)}</Text> · Burn
            now: <Text bold>{formatRate(burn)}</Text> · {formatRunway(hours)}
          </Text>
        ) : (
          <Text color="yellow">Credit unavailable (Vast account endpoint failed).</Text>
        )}
        <Text color="gray">
          Stopped instances still pay for their disk. Instances not tracked by this Mac have no agent token, so
          they can't be backed up — only stopped or destroyed.
        </Text>
      </Box>

      <Box marginTop={1} flexDirection="column">
        {items.length === 0 ? (
          <Text color="gray">No instances on this account — nothing is billing.</Text>
        ) : (
          <>
            <Text color="gray">
              {"  "}
              {"ID".padEnd(10)}
              {"STATE".padEnd(18)}
              {"GPU".padEnd(16)}
              {"NOW".padEnd(14)}
              {"AGE".padEnd(12)}
              {"LABEL / TRACKING"}
            </Text>
            {items.map((it, idx) => {
              const i = it.instance;
              const sel = idx === cursor;
              const state = isStoppedInstance(i)
                ? "stopped"
                : `${i.actual_status || "starting"}${i.intended_status && i.intended_status !== i.actual_status ? `→${i.intended_status}` : ""}`;
              const age = i.start_date ? formatDuration(Math.max(0, Math.round(now - i.start_date))) : "?";
              return (
                <Text key={i.id} inverse={sel && active} wrap="truncate-end">
                  {sel ? "› " : "  "}
                  {`#${i.id}`.padEnd(10)}
                  {state.slice(0, 17).padEnd(18)}
                  {(i.gpu_name || "?").slice(0, 15).padEnd(16)}
                  {formatRate(it.burn.perHour).padEnd(14)}
                  {age.padEnd(12)}
                  <Text color={it.tracked ? "green" : "yellow"}>
                    {it.tracked ? "tracked (this Mac)" : "UNTRACKED"}
                  </Text>
                  {i.label ? <Text color="gray"> · {i.label}</Text> : null}
                </Text>
              );
            })}
          </>
        )}
      </Box>

      <Box marginTop={1} columnGap={2} flexWrap="wrap">
        <Text color="cyan">[↑↓] Select</Text>
        <Text color="cyan">[x] Stop</Text>
        <Text color="cyan">[s] Start</Text>
        <Text color="cyan">[d] Destroy (backup if tracked)</Text>
        <Text color="cyan">[D] Destroy (no backup)</Text>
        <Text color="cyan">[r] Refresh</Text>
      </Box>

      {confirm && (
        <Box marginTop={1}>
          <Text color="yellow" bold>
            {confirm.action === "stop"
              ? `Stop #${confirm.item.instance.id}? Compute billing stops; disk (${formatRate(confirm.item.instance.storage_total_cost ?? 0)}) keeps billing. [y] Yes  [n / Esc] Cancel`
              : confirm.action === "destroy"
                ? `Back up (restic) and destroy #${confirm.item.instance.id}? [y] Yes  [n / Esc] Cancel`
                : `Destroy #${confirm.item.instance.id} WITHOUT backup? Its disk is lost${confirm.item.tracked ? " (changes since the last snapshot)" : ""}. [y] Yes  [n / Esc] Cancel`}
          </Text>
        </Box>
      )}
      {busy && <Text color="yellow">{busy}</Text>}
      {message && <Text color="green">{message}</Text>}
      {error && <Text color="red">{error}</Text>}
    </Box>
  );
}
