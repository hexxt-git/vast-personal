import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useApp, useInput, useStdout } from "ink";
import { launchMoonlight } from "../api/moonlight.ts";
import { checkTcpPort } from "../api/tailscale.ts";
import { costPerTb, type VastClient, type VastOffer } from "../api/vast.ts";
import type { Config, SearchFilters, Secrets, SessionState } from "../config/schema.ts";
import { saveConfig } from "../config/store.ts";
import {
  downActiveVm,
  inspectExistingSession,
  provisionAndBoot,
  resumeStoppedVm,
  waitForVmReady,
  type BootProgress,
} from "../lifecycle.ts";
import { ActiveView } from "./ActiveView.tsx";
import { BootProgressView } from "./BootProgressView.tsx";
import { FavoritesView } from "./FavoritesView.tsx";
import { SearchView } from "./SearchView.tsx";
import { TeardownCountdown } from "./TeardownCountdown.tsx";

type Tab = "favorites" | "search" | "active";
type Overlay =
  | { kind: "none" }
  | { kind: "confirm"; offer: VastOffer }
  | { kind: "boot"; progress: BootProgress; error?: string | null }
  | { kind: "streaming"; host: string }
  | { kind: "teardown" }
  | { kind: "destroying"; status: string; error?: string | null };

interface Props {
  vast: VastClient;
  initialConfig: Config;
  secrets: Secrets;
}

export function App({ vast, initialConfig, secrets }: Props) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [size, setSize] = useState({
    columns: stdout.columns || 80,
    rows: stdout.rows || 24,
  });
  const [cfg, setCfg] = useState<Config>(initialConfig);
  const [tab, setTab] = useState<Tab>("favorites");
  const [overlay, setOverlay] = useState<Overlay>({ kind: "none" });
  const [inputLocked, setInputLocked] = useState(false);
  const [editingDisk, setEditingDisk] = useState(false);
  const [diskDraft, setDiskDraft] = useState("");
  const bootAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const onResize = () => {
      setSize({
        columns: stdout.columns || 80,
        rows: stdout.rows || 24,
      });
    };
    stdout.on("resize", onResize);
    return () => {
      stdout.off("resize", onResize);
    };
  }, [stdout]);

  const favoriteIds = useMemo(() => new Set(cfg.favorites.map((f) => f.machine_id)), [cfg.favorites]);

  const updateConfig = useCallback((next: Config) => {
    setCfg(next);
    saveConfig(next);
  }, []);

  const toggleFavorite = useCallback(
    (machineId: number, label = "") => {
      const exists = cfg.favorites.some((f) => f.machine_id === machineId);
      const favorites = exists
        ? cfg.favorites.filter((f) => f.machine_id !== machineId)
        : [...cfg.favorites, { machine_id: machineId, label }];
      updateConfig({ ...cfg, favorites });
    },
    [cfg, updateConfig],
  );

  const updateFilters = useCallback(
    (filters: SearchFilters) =>
      updateConfig({ ...cfg, disk_gb: Math.max(20, Math.round(filters.min_disk)), filters }),
    [cfg, updateConfig],
  );

  const startStream = useCallback(
    async (host: string) => {
      const reachable = await checkTcpPort(host, 47989, 2500);
      if (!reachable) {
        setOverlay({ kind: "none" });
        setTab("active");
        return;
      }

      setOverlay({ kind: "streaming", host });
      const startedAt = Date.now();
      let exitCode = -1;
      try {
        exitCode = await launchMoonlight(host, "Desktop", cfg.paths.moonlight, true);
      } catch {
        exitCode = -1;
      }

      // Only show auto-destroy countdown after a real session; if Moonlight failed/closed immediately, return to Active VM.
      const elapsedMs = Date.now() - startedAt;
      if (exitCode !== 0 || elapsedMs < 3000) {
        setOverlay({ kind: "none" });
        setTab("active");
        return;
      }
      setOverlay({ kind: "teardown" });
    },
    [cfg.paths.moonlight],
  );

  const runBootTask = useCallback(
    async (
      initialDetail: string,
      task: (onProgress: (p: BootProgress) => void, signal: AbortSignal) => Promise<{ host: string }>,
    ) => {
      bootAbortRef.current?.abort();
      const ac = new AbortController();
      bootAbortRef.current = ac;

      setOverlay({
        kind: "boot",
        progress: { stage: "booting", detail: initialDetail },
      });
      try {
        const { host } = await task((progress) => {
          if (!ac.signal.aborted) setOverlay({ kind: "boot", progress });
        }, ac.signal);
        if (!ac.signal.aborted) await startStream(host);
      } catch (e) {
        if (ac.signal.aborted) return;
        setOverlay((prev) =>
          prev.kind === "boot"
            ? { ...prev, error: e instanceof Error ? e.message : String(e) }
            : {
                kind: "boot",
                progress: { stage: "booting", detail: "" },
                error: e instanceof Error ? e.message : String(e),
              },
        );
      } finally {
        if (bootAbortRef.current === ac) bootAbortRef.current = null;
      }
    },
    [startStream],
  );

  const handleLaunch = useCallback(
    (offer: VastOffer) => {
      // Ink may deliver a second keypress before re-render; never start two rentals.
      if (bootAbortRef.current) return;
      void runBootTask(`Renting offer #${offer.id}...`, (onProgress, signal) =>
        provisionAndBoot(vast, cfg, secrets, offer, onProgress, signal),
      );
    },
    [vast, cfg, secrets, runBootTask],
  );

  const resumeBoot = useCallback(
    (state: SessionState) => {
      void runBootTask(`Reconnecting to instance #${state.instance_id}...`, (onProgress, signal) =>
        waitForVmReady(vast, cfg, secrets, state, onProgress, signal),
      );
    },
    [vast, cfg, secrets, runBootTask],
  );

  const resumeStopped = useCallback(
    (state: SessionState) => {
      if (bootAbortRef.current) return;
      void runBootTask(`Starting stopped instance #${state.instance_id}...`, (onProgress, signal) =>
        resumeStoppedVm(vast, cfg, secrets, state, onProgress, signal),
      );
    },
    [vast, cfg, secrets, runBootTask],
  );

  useEffect(() => {
    let cancelled = false;
    inspectExistingSession(vast, initialConfig)
      .then((session) => {
        if (cancelled) return;
        if (session.kind === "ready") {
          setTab("active");
        } else if (session.kind === "booting") {
          resumeBoot(session.state);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      bootAbortRef.current?.abort();
    };
    // Run startup session recovery once on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleDestroy = useCallback(async () => {
    setOverlay({ kind: "destroying", status: "Backing up & destroying VM..." });
    try {
      await downActiveVm(vast, cfg, {
        onLog: (status) => setOverlay({ kind: "destroying", status }),
      });
      setOverlay({ kind: "none" });
      setTab("favorites");
    } catch (e) {
      setOverlay({
        kind: "destroying",
        status: "Teardown failed",
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }, [vast, cfg]);

  const requestLaunch = useCallback((offer: VastOffer) => {
    setOverlay({ kind: "confirm", offer });
  }, []);

  useInput((input, key) => {
    if (overlay.kind === "confirm") {
      if (editingDisk) {
        if (key.escape) {
          setEditingDisk(false);
        } else if (key.return) {
          const num = Math.round(Number(diskDraft.trim()));
          if (num >= 20) {
            updateConfig({ ...cfg, disk_gb: num, filters: { ...cfg.filters, min_disk: num } });
          }
          setEditingDisk(false);
        } else if (key.backspace || key.delete) {
          setDiskDraft((d) => d.slice(0, -1));
        } else if (/^\d$/.test(input)) {
          setDiskDraft((d) => d + input);
        }
        return;
      }
      const k = input.toLowerCase();
      if (k === "y") {
        handleLaunch(overlay.offer);
      } else if (k === "d") {
        setDiskDraft(String(cfg.disk_gb));
        setEditingDisk(true);
      } else if (k === "n" || key.escape) {
        setOverlay({ kind: "none" });
      }
      return;
    }
    if (overlay.kind === "boot") {
      if (overlay.error && (key.escape || key.return)) {
        setOverlay({ kind: "none" });
        setTab("active");
      } else if (!overlay.error && key.escape) {
        bootAbortRef.current?.abort();
        setOverlay({ kind: "none" });
        setTab("active");
      }
      return;
    }
    if (overlay.kind === "destroying" && overlay.error && (key.escape || key.return)) {
      setOverlay({ kind: "none" });
      setTab("active");
      return;
    }
    if (overlay.kind !== "none" || inputLocked) return;

    if (input === "1") setTab("favorites");
    else if (input === "2") setTab("search");
    else if (input === "3") setTab("active");
    else if (input === "q") exit();
  });

  const mainActive = overlay.kind === "none";
  const maxListRows = Math.max(6, size.rows - 10);

  return (
    <Box flexDirection="column" width={size.columns} paddingX={1}>
      <Box justifyContent="space-between" marginBottom={1} borderStyle="single" borderTop={false} borderLeft={false} borderRight={false} borderColor="gray">
        <Box gap={2}>
          <Text bold color="magenta">
            vast-personal
          </Text>
          <Text bold={tab === "favorites"} color={tab === "favorites" ? "cyan" : "gray"}>
            [1] Favorites
          </Text>
          <Text bold={tab === "search"} color={tab === "search" ? "cyan" : "gray"}>
            [2] Search
          </Text>
          <Text bold={tab === "active"} color={tab === "active" ? "cyan" : "gray"}>
            [3] Active VM
          </Text>
        </Box>
        <Text color="gray">[q] Quit</Text>
      </Box>

      <Box flexDirection="column" flexGrow={1}>

      {overlay.kind === "confirm" && (
        <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={2} paddingY={1}>
          <Text bold color="yellow">
            Confirm Cloud Workstation Launch
          </Text>
          <Box flexDirection="column" marginTop={1}>
            <Text>
              GPU: <Text bold>{overlay.offer.gpu_name}</Text> ({Math.round(overlay.offer.gpu_ram / 1024)} GB VRAM)
            </Text>
            <Text>
              Host: <Text bold>m:{overlay.offer.machine_id}</Text> · Offer #{overlay.offer.id} · {overlay.offer.geolocation || "-"}
            </Text>
            <Text>
              Cost: <Text bold color="yellow">${overlay.offer.dph_total.toFixed(2)}/hr</Text> · BW Down/Up:{" "}
              ${costPerTb(overlay.offer.inet_down_cost).toFixed(1)}/${costPerTb(overlay.offer.inet_up_cost).toFixed(1)}/TB
            </Text>
            <Text>
              Disk: <Text bold>{cfg.disk_gb} GB</Text> ({Math.round(overlay.offer.disk_bw)} MB/s) · Hostname: {cfg.hostname}
            </Text>
          </Box>
          {editingDisk ? (
            <Box marginTop={1}>
              <Text color="cyan">Set VM disk size GB (Enter to save, Esc to cancel): </Text>
              <Text bold>{diskDraft}_</Text>
            </Box>
          ) : (
            <Box marginTop={1}>
              <Text>
                Press <Text bold color="green">[y]</Text> to rent &amp; boot,{" "}
                <Text bold color="cyan">[d]</Text> to change disk size, or{" "}
                <Text bold color="red">[n] / [Esc]</Text> to cancel.
              </Text>
            </Box>
          )}
        </Box>
      )}

      {overlay.kind === "boot" && (
        <Box flexDirection="column">
          <BootProgressView progress={overlay.progress} error={overlay.error} />
          <Text color="gray">
            {overlay.error
              ? "Press Enter or Esc to return."
              : "Press Esc to view [3] Active VM (VM continues booting in background)."}
          </Text>
        </Box>
      )}

      {overlay.kind === "streaming" && (
        <Box borderStyle="round" borderColor="green" paddingX={2} paddingY={1}>
          <Text color="green">
            Streaming via Moonlight to <Text bold>{overlay.host}</Text> (close Moonlight to end session)...
          </Text>
        </Box>
      )}

      {overlay.kind === "teardown" && (
        <TeardownCountdown
          seconds={cfg.teardown_seconds}
          onKeep={() => {
            setOverlay({ kind: "none" });
            setTab("active");
          }}
          onDestroy={handleDestroy}
        />
      )}

      {overlay.kind === "destroying" && (
        <Box flexDirection="column" borderStyle="round" borderColor={overlay.error ? "red" : "yellow"} paddingX={2} paddingY={1}>
          <Text color={overlay.error ? "red" : "yellow"}>{overlay.error || overlay.status}</Text>
          {overlay.error && <Text color="gray">Press Enter or Esc to return.</Text>}
        </Box>
      )}

      {mainActive && tab === "favorites" && (
        <FavoritesView
          vast={vast}
          favorites={cfg.favorites}
          onLaunch={requestLaunch}
          onToggleFavorite={toggleFavorite}
          onInputLockChange={setInputLocked}
          active={mainActive}
        />
      )}

      {mainActive && tab === "search" && (
        <SearchView
          vast={vast}
          filters={cfg.filters}
          favoriteIds={favoriteIds}
          onUpdateFilters={updateFilters}
          onLaunch={requestLaunch}
          onToggleFavorite={toggleFavorite}
          onInputLockChange={setInputLocked}
          maxRows={maxListRows}
          active={mainActive}
        />
      )}

      {mainActive && tab === "active" && (
        <ActiveView
          vast={vast}
          cfg={cfg}
          onConnect={startStream}
          onResume={resumeStopped}
          onInputLockChange={setInputLocked}
          active={mainActive}
        />
      )}
      </Box>
    </Box>
  );
}
