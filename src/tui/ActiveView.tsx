import React, { useCallback, useEffect, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { VastClient } from "../api/vast.ts";
import type { Config, SessionState } from "../config/schema.ts";
import {
  backupActiveVm,
  downActiveVm,
  formatDuration,
  formatSyncSummary,
  getActiveStatus,
  isStoppedInstance,
  mapAgentStage,
  openVmWebUi,
  othersWarning,
  statusMoney,
  type ActiveStatusInfo,
  type BootProgress,
} from "../lifecycle.ts";
import { BootProgressView } from "./BootProgressView.tsx";
import { SyncPanel } from "./SyncPanel.tsx";

const LEVEL_COLOR = { ok: undefined, low: "yellow", critical: "red" } as const;

interface Props {
  vast: VastClient;
  cfg: Config;
  onConnect: (host: string) => void;
  onResume: (state: SessionState) => void;
  onInputLockChange: (locked: boolean) => void;
  active: boolean;
}

type ConfirmAction = "destroy" | "force_destroy" | "stop";

export function ActiveView({ vast, cfg, onConnect, onResume, onInputLockChange, active }: Props) {
  const [info, setInfo] = useState<ActiveStatusInfo | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showSync, setShowSync] = useState(true);

  useEffect(() => {
    onInputLockChange(busy !== null || confirmAction !== null);
    return () => onInputLockChange(false);
  }, [busy, confirmAction, onInputLockChange]);

  const refreshSeq = useRef(0);
  const inFlight = useRef(false);
  useEffect(
    () => () => {
      refreshSeq.current++;
    },
    [],
  );

  // Polls can take longer than the interval (agent/ping timeouts); skip overlapping ticks and
  // drop results superseded by a forced refresh so stale status never overwrites fresh status.
  const refresh = useCallback(
    async (force = false) => {
      if (inFlight.current && !force) return;
      inFlight.current = true;
      const seq = ++refreshSeq.current;
      try {
        const st = await getActiveStatus(vast, cfg);
        if (seq !== refreshSeq.current) return;
        setInfo(st);
        setError(null);
      } catch (e) {
        if (seq !== refreshSeq.current) return;
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (seq === refreshSeq.current) inFlight.current = false;
      }
    },
    [vast, cfg],
  );

  const inst = info?.instance ?? null;
  const isRunning = inst?.actual_status?.toLowerCase() === "running";
  const isStopped = Boolean(inst && isStoppedInstance(inst));
  const canConnect = Boolean(isRunning && info?.agent?.stage === "ready" && info?.agent?.sunshine_ready);
  const isBooting = Boolean(inst && !isStopped && !canConnect);

  useEffect(() => {
    refresh(true);
    const timer = setInterval(() => refresh(), isBooting ? 3000 : 5000);
    return () => clearInterval(timer);
  }, [refresh, isBooting]);

  useInput(
    (input, key) => {
      if (busy || !info) return;
      const k = input.toLowerCase();
      if (k === "r") {
        refresh(true);
        return;
      }
      if (!inst) return;

      if (confirmAction) {
        if (k === "y") {
          const action = confirmAction;
          setConfirmAction(null);
          if (action === "destroy" || action === "force_destroy") {
            const force = action === "force_destroy";
            setBusy(force ? "Destroying VM (no backup)..." : "Backing up & destroying VM...");
            setMessage(null);
            setError(null);
            downActiveVm(vast, cfg, { force, onLog: (m) => setBusy(m) })
              .then(({ instanceId, backedUp }) => {
                setMessage(`Instance #${instanceId} ${backedUp ? "backed up and " : ""}destroyed.`);
                return refresh(true);
              })
              .catch((e) => setError(e instanceof Error ? e.message : String(e)))
              .finally(() => setBusy(null));
          } else {
            setBusy("Stopping VM (keeping disk)...");
            setMessage(null);
            setError(null);
            vast
              .stopInstance(inst.id)
              .then(() => {
                setMessage(`Instance #${inst.id} stopped (disk retained).`);
                return refresh(true);
              })
              .catch((e) => setError(e instanceof Error ? e.message : String(e)))
              .finally(() => setBusy(null));
          }
        } else if (k === "n" || key.escape) {
          setConfirmAction(null);
        }
        return;
      }

      if (k === "c") {
        if (!isRunning) {
          setError(`VM is not running yet (status: ${inst.actual_status || "starting"}).`);
          return;
        }
        if (!canConnect) {
          setError(
            `VM is not ready yet (stage: ${info.agent?.stage || "booting"}, Sunshine: ${info.agent?.sunshine_ready ? "ready" : "starting"}).`,
          );
          return;
        }
        setError(null);
        onConnect(info.host);
      } else if (k === "b") {
        if (!isRunning || !info.agent) {
          setError("Cannot backup yet — VM agent is not reachable.");
          return;
        }
        setBusy("Running restic backup...");
        setMessage(null);
        setError(null);
        backupActiveVm(vast, cfg)
          .then((res) => {
            if (res.ok) setMessage("Backup completed successfully.");
            else setError(`Backup failed (exit ${res.exit_code}): ${res.output.slice(0, 200)}`);
          })
          .catch((e) => setError(e instanceof Error ? e.message : String(e)))
          .finally(() => setBusy(null));
      } else if (input === "d") {
        setConfirmAction("destroy");
      } else if (input === "D") {
        setConfirmAction("force_destroy");
      } else if (k === "s") {
        if (!isStopped) {
          setError("VM is not stopped.");
        } else if (!info.state) {
          setError("No local session (agent token) for this VM; start it from the Vast console.");
        } else {
          setError(null);
          onResume(info.state);
        }
      } else if (k === "x") {
        if (isStopped) {
          setError("VM is already stopped.");
          return;
        }
        setConfirmAction("stop");
      } else if (k === "w") {
        if (!info.agent) {
          setError("VM agent is not reachable yet.");
          return;
        }
        openVmWebUi(vast, cfg)
          .then((url) => setMessage(`Opened ${url} in your browser.`))
          .catch((e) => setError(e instanceof Error ? e.message : String(e)));
      } else if (k === "v") {
        setShowSync((v) => !v);
      }
    },
    { isActive: active },
  );

  if (!info) return <Text color="gray">Loading active VM status...</Text>;

  const money = statusMoney(info);
  const warning = othersWarning(info.others);
  const moneyText = (
    <Text>
      Cost: <Text bold>{money.rate}</Text>
      {money.session ? ` · ${money.session}` : ""} ·{" "}
      <Text bold color={LEVEL_COLOR[money.level]}>
        {money.credit ?? "credit unavailable"}
      </Text>
    </Text>
  );
  const tsProblem = inst && !info.localTailscale.ok ? info.localTailscale.problem : null;
  const warningText = warning && (
    <Text color="yellow" bold>
      ⚠ {warning} — see [4] Account
    </Text>
  );

  if (!inst) {
    return (
      <Box flexDirection="column">
        <Text color="gray">No active VM running. Pick a host in [1] Recent or [2] Search.</Text>
        {warningText}
        {moneyText}
        {message && <Text color="green">{message}</Text>}
        {error && <Text color="red">{error}</Text>}
      </Box>
    );
  }

  const bootProgress: BootProgress | null = isBooting
    ? !isRunning
      ? {
          stage: "booting",
          instanceId: inst.id,
          detail: `Instance #${inst.id}: ${inst.actual_status || "starting"}${inst.status_msg ? ` · ${inst.status_msg}` : ""}`,
        }
      : !info.agent
        ? {
            stage: "apt",
            instanceId: inst.id,
            detail: tsProblem ?? `Waiting for VM agent & Tailscale (${info.host})...`,
          }
        : {
            stage: mapAgentStage(info.agent.stage),
            instanceId: inst.id,
            detail: `VM stage: ${info.agent.stage} · agent ${info.host}:${cfg.agent_port} · Sunshine: ${info.agent.sunshine_ready ? "listening" : "starting"}`,
            logTail: info.agent.log_tail,
          }
    : null;
  const bootError = info.agent?.stage === "error" ? info.agent.error || "VM onstart failed" : null;

  return (
    <Box flexDirection="column">
      <Text bold color={canConnect ? "green" : isStopped ? "yellow" : "cyan"}>
        Active VM · #{inst.id} ({inst.actual_status || "starting"})
        {info.state?.instance_id !== inst.id ? " · not tracked by this Mac (no agent token)" : ""}
      </Text>
      {tsProblem && (
        <Text color="red" bold>
          ⚠ {tsProblem}
        </Text>
      )}
      {warningText}

      {bootProgress && (
        <Box marginTop={1}>
          <BootProgressView progress={bootProgress} error={bootError} />
        </Box>
      )}

      <Box flexDirection="column" marginTop={1}>
        <Text>
          GPU: <Text bold>{inst.gpu_name}</Text> ({inst.geolocation}) · Machine m:{inst.machine_id}
        </Text>
        <Text>
          Uptime: <Text bold>{formatDuration(info.uptimeSeconds)}</Text> · Disk: {inst.disk_space ? `${Math.round(inst.disk_space)} GB` : "?"}
        </Text>
        {moneyText}
        <Text>
          Host: <Text bold>{info.host}</Text> · Tailscale:{" "}
          {!info.localTailscale.ok
            ? `this Mac ${info.localTailscale.state}`
            : info.peer?.online
            ? `${info.peer.connection}${info.peer.relay ? ` (${info.peer.relay})` : ""}${
                info.pingMs != null ? ` · ${info.pingMs.toFixed(1)}ms` : ""
              }`
            : "offline / direct"}
        </Text>
        <Text>
          VM Agent: {info.agent ? `${info.agent.stage} (Sunshine: ${info.agent.sunshine_ready ? "ready" : "not ready"})` : "unreachable"}
        </Text>
        {info.agent && (
          <Text
            color={
              info.agent.sync?.last_attempt && !info.agent.sync.last_attempt.ok
                ? "red"
                : info.agent.sync?.healthy === false && info.agent.sync.enabled && info.agent.sync.last_attempt
                  ? "yellow"
                  : undefined
            }
          >
            Sync: {formatSyncSummary(info.agent.sync, info.agent.now)}
          </Text>
        )}
        {info.agent && showSync && <SyncPanel agent={info.agent} />}
      </Box>

      <Box marginTop={1} columnGap={2} flexWrap="wrap">
        <Text color={canConnect ? "cyan" : "gray"}>
          [c] Connect{canConnect ? "" : " (waiting for Sunshine)"}
        </Text>
        <Text color={isRunning && info.agent ? "cyan" : "gray"}>[b] Sync now</Text>
        <Text color={info.agent ? "cyan" : "gray"}>[w] Web</Text>
        <Text color={isStopped ? "gray" : "cyan"}>[d] Backup &amp; Destroy</Text>
        <Text color="cyan">[D] Destroy (no backup)</Text>
        {isStopped ? (
          <Text color="cyan">[s] Start</Text>
        ) : (
          <Text color="cyan">[x] Stop (Keep Disk)</Text>
        )}
        <Text color={info.agent?.sync ? "cyan" : "gray"}>[v] {showSync ? "Hide" : "Show"} sync</Text>
        <Text color="cyan">[r] Refresh</Text>
      </Box>

      {confirmAction && (
        <Box marginTop={1}>
          <Text color="yellow" bold>
            {confirmAction === "destroy"
              ? `Confirm restic backup & destroy of #${inst.id}? [y] Yes  [n / Esc] Cancel`
              : confirmAction === "force_destroy"
                ? `Destroy #${inst.id} WITHOUT backup? Unsaved changes since the last snapshot are lost. [y] Yes  [n / Esc] Cancel`
                : `Confirm stopping #${inst.id} (keeps disk, stops compute billing)? [y] Yes  [n / Esc] Cancel`}
          </Text>
        </Box>
      )}

      {busy && <Text color="yellow">{busy}</Text>}
      {message && <Text color="green">{message}</Text>}
      {error && <Text color="red">{error}</Text>}
    </Box>
  );
}
