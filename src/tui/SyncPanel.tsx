import React from "react";
import { Box, Text } from "ink";
import type { AgentStatus } from "../api/agent.ts";
import { formatBytes, formatDuration } from "../lifecycle.ts";
import { formatClock, nextSyncText, parseResticTime, runRow } from "../syncView.ts";

const MAX_RUNS = 5;
const MAX_SNAPSHOTS = 6;

export function SyncPanel({ agent }: { agent: AgentStatus }) {
  const sync = agent.sync;
  if (!sync) return null;
  const runs = (sync.history ?? []).slice(0, MAX_RUNS);
  const snaps = sync.snapshots.slice(0, MAX_SNAPSHOTS);
  const prune =
    sync.last_prune_at != null
      ? `pruned ${formatDuration(Math.max(0, Math.round((agent.now ?? Date.now() / 1000) - sync.last_prune_at)))} ago`
      : null;

  return (
    <Box flexDirection="column" marginTop={1} paddingLeft={2} borderStyle="single" borderTop={false} borderRight={false} borderBottom={false} borderColor="gray">
      <Text>
        <Text color="cyan">{nextSyncText(sync, agent.now)}</Text>
        <Text color="gray">
          {" "}· keep {sync.retention ?? `last ${sync.keep_last}`}
          {prune ? ` · ${prune}` : ""}
          {agent.disk ? ` · VM disk ${formatBytes(agent.disk.used)} / ${formatBytes(agent.disk.total)}` : ""}
        </Text>
      </Text>
      {sync.last_prune_error && <Text color="yellow" wrap="truncate-end">prune failed: {sync.last_prune_error}</Text>}

      {runs.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Text color="gray">Recent syncs</Text>
          {runs.map((r, i) => {
            const row = runRow(r, agent.now);
            return (
              <Text key={`${r.started_at}-${i}`} wrap="truncate-end">
                {"  "}
                <Text color={row.ok ? "green" : "red"}>{row.ok ? "✓" : "✗"}</Text> {row.when.padEnd(12)}
                <Text color="gray">{row.trigger.padEnd(10)}</Text>
                <Text color={row.ok ? undefined : "red"}>{row.detail}</Text>
              </Text>
            );
          })}
        </Box>
      )}

      <Box flexDirection="column" marginTop={1}>
        <Text color="gray">
          Snapshots ({sync.snapshots.length}
          {sync.snapshots.length > snaps.length ? `, newest ${snaps.length}` : ""})
        </Text>
        {snaps.length === 0 ? (
          <Text color="gray">{"  "}none yet</Text>
        ) : (
          <Text wrap="wrap">
            {"  "}
            {snaps
              .map((s) => {
                const ms = parseResticTime(s.time);
                return `${s.id} ${ms != null ? formatClock(ms) : s.time}`;
              })
              .join("  ·  ")}
          </Text>
        )}
      </Box>
    </Box>
  );
}
