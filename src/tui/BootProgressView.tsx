import React, { useEffect, useState } from "react";
import { Box, Text } from "ink";
import { configPaths } from "../config/store.ts";
import { BOOT_STEPS, formatDuration, type BootProgress } from "../lifecycle.ts";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

interface Props {
  progress: BootProgress;
  error?: string | null;
}

export function BootProgressView({ progress, error }: Props) {
  const [tick, setTick] = useState(0);
  const [startedAt] = useState(() => Date.now());
  const [events, setEvents] = useState<string[]>([]);

  useEffect(() => {
    if (error) return;
    const timer = setInterval(() => setTick((t) => t + 1), 250);
    return () => clearInterval(timer);
  }, [error]);

  const frame = tick % SPINNER.length;
  const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);

  useEffect(() => {
    const line = progress.detail?.trim();
    if (!line) return;
    const normalize = (s: string) => s.replace(/#\d+/g, "#N");
    setEvents((prev) => {
      const last = prev[prev.length - 1];
      if (last && normalize(last) === normalize(line)) {
        return [...prev.slice(0, -1), line];
      }
      return [...prev.slice(-4), line];
    });
  }, [progress.detail]);

  const currentIdx = BOOT_STEPS.findIndex((s) => s.key === progress.stage);
  const tailLines = progress.logTail && progress.logTail.length > 0 ? progress.logTail : events;
  const tailLabel =
    progress.logTail && progress.logTail.length > 0 ? "VM onstart output" : "Recent events";

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={error ? "red" : "cyan"} paddingX={2} paddingY={1}>
      <Box justifyContent="space-between">
        <Text bold color={error ? "red" : "cyan"}>
          {error ? "Provisioning Failed" : `${SPINNER[frame]} Starting Cloud GPU Workstation`}
        </Text>
        <Text color="gray">{formatDuration(elapsedSec)}</Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        {BOOT_STEPS.map((step, idx) => {
          const done = idx < currentIdx;
          const active = idx === currentIdx;
          const icon = done ? "✓" : active ? (error ? "✗" : SPINNER[frame]) : "·";
          const color = done ? "green" : active ? (error ? "red" : "yellow") : "gray";
          return (
            <Text key={step.key} color={color} bold={active}>
              {icon} {step.label}
            </Text>
          );
        })}
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text color={error ? "red" : "white"} wrap={error ? "wrap" : "truncate-end"}>
          {error || progress.detail}
        </Text>
      </Box>

      {tailLines.length > 0 && (
        <Box
          flexDirection="column"
          marginTop={1}
          borderStyle="single"
          borderTop={true}
          borderBottom={false}
          borderLeft={false}
          borderRight={false}
          borderColor="gray"
          paddingTop={0}
        >
          <Text color="gray" dimColor>
            {tailLabel}:
          </Text>
          {tailLines.map((ln, i) => (
            <Text key={i} color="gray" wrap="truncate-end">
              {"  "}
              {ln}
            </Text>
          ))}
        </Box>
      )}

      <Box marginTop={1}>
        <Text color="gray" dimColor>
          Log: {configPaths().logFile}
        </Text>
      </Box>
    </Box>
  );
}
