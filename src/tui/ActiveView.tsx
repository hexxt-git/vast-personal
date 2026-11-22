import React, { useCallback, useEffect, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { VastClient } from "../api/vast.ts";
import type { Config } from "../config/schema.ts";
import {
  backupActiveVm,
  downActiveVm,
  formatDuration,
  getActiveStatus,
  mapAgentStage,
  type ActiveStatusInfo,
  type BootProgress,
} from "../lifecycle.ts";
import { BootProgressView } from "./BootProgressView.tsx";

interface Props {
  vast: VastClient;
  cfg: Config;
  onConnect: (host: string) => void;
  onInputLockChange: (locked: boolean) => void;
  active: boolean;
}

export function ActiveView({ vast, cfg, onConnect, onInputLockChange, active }: Props) {
  const [info, setInfo] = useState<ActiveStatusInfo | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<"destroy" | "stop" | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    onInputLockChange(busy !== null || confirmAction !== null);
    return () => onInputLockChange(false);
  }, [busy, confirmAction, onInputLockChange]);

  const refresh = useCallback(async () => {
    try {
      const st = await getActiveStatus(vast, cfg);
      setInfo(st);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [vast, cfg]);

  const inst = info?.instance ?? null;
  const isRunning = inst?.actual_status?.toLowerCase() === "running";
  const isStopped = inst?.intended_status?.toLowerCase() === "stopped" && !isRunning;
  const canConnect = Boolean(isRunning && info?.agent?.stage === "ready" && info?.agent?.sunshine_ready);
  const isBooting = Boolean(inst && !isStopped && !canConnect);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, isBooting ? 3000 : 5000);
    return () => clearInterval(timer);
  }, [refresh, isBooting]);

  useInput(
    (input, key) => {
      if (busy || !inst || !info) return;
      const k = input.toLowerCase();

      if (confirmAction) {
        if (k === "y") {
          const action = confirmAction;
          setConfirmAction(null);
          if (action === "destroy") {
            setBusy("Backing up & destroying VM...");
            setMessage(null);
            setError(null);
            downActiveVm(vast, cfg, { onLog: (m) => setBusy(m) })
              .then(({ instanceId }) => {
                setMessage(`Instance #${instanceId} backed up and destroyed.`);
                return refresh();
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
                return refresh();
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
      } else if (k === "d") {
        setConfirmAction("destroy");
      } else if (k === "x") {
        setConfirmAction("stop");
      } else if (k === "r") {
        refresh();
      }
    },
    { isActive: active },
  );

  if (!info) return <Text color="gray">Loading active VM status...</Text>;

  if (!inst) {
    return (
      <Box flexDirection="column">
        <Text color="gray">No active VM running. Pick a host in [1] Favorites or [2] Search.</Text>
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
            detail: `Waiting for VM agent & Tailscale (${info.host})...`,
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
      </Text>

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
          Uptime: <Text bold>{formatDuration(info.uptimeSeconds)}</Text> · Rate:{" "}
          <Text bold>${inst.dph_total.toFixed(2)}/hr</Text> · Est. Cost:{" "}
          <Text bold color="yellow">${info.estimatedCost.toFixed(3)}</Text>
        </Text>
        <Text>
          Host: <Text bold>{info.host}</Text> · Tailscale:{" "}
          {info.peer?.online
            ? `${info.peer.connection}${info.peer.relay ? ` (${info.peer.relay})` : ""}${
                info.pingMs != null ? ` · ${info.pingMs.toFixed(1)}ms` : ""
              }`
            : "offline / direct"}
        </Text>
        <Text>
          VM Agent: {info.agent ? `${info.agent.stage} (Sunshine: ${info.agent.sunshine_ready ? "ready" : "not ready"})` : "unreachable"}
        </Text>
      </Box>

      <Box marginTop={1} gap={2}>
        <Text color={canConnect ? "cyan" : "gray"}>
          [c] Connect{canConnect ? "" : " (waiting for Sunshine)"}
        </Text>
        <Text color={isRunning && info.agent ? "cyan" : "gray"}>[b] Backup</Text>
        <Text color="cyan">[d] Backup &amp; Destroy</Text>
        <Text color="cyan">[x] Stop (Keep Disk)</Text>
        <Text color="cyan">[r] Refresh</Text>
      </Box>

      {confirmAction && (
        <Box marginTop={1}>
          <Text color="yellow" bold>
            {confirmAction === "destroy"
              ? `Confirm restic backup & destroy of #${inst.id}? [y] Yes  [n / Esc] Cancel`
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
