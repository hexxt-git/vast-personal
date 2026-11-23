export interface SyncRun {
  trigger: string;
  started_at: number;
  finished_at?: number;
  duration?: number;
  ok?: boolean;
  exit_code?: number;
  error?: string;
  warning?: string;
  snapshot_id?: string;
  files_new?: number;
  files_changed?: number;
  data_added?: number;
}

export interface SyncInfo {
  enabled: boolean;
  healthy: boolean;
  interval_sec: number;
  keep_last: number;
  retention?: string;
  running: { trigger: string; started_at: number } | null;
  last_attempt: SyncRun | null;
  last_success: SyncRun | null;
  consecutive_failures: number;
  snapshots: { id: string; time: string }[];
  next_at: number | null;
  last_prune_at?: number | null;
  last_prune_error?: string | null;
  /** Newest first. */
  history?: SyncRun[];
}

export interface AgentStatus {
  stage: string;
  error: string | null;
  sunshine_ready: boolean;
  restored?: boolean;
  log_tail?: string[];
  sync?: SyncInfo;
  disk?: { total: number; used: number; free: number } | null;
  tailscale?: { state: string | null; ip: string | null; online: boolean } | null;
  uptime_sec?: number | null;
  /** VM clock (epoch seconds); sync timestamps are relative to it. */
  now?: number;
}

export interface AgentBackupResult {
  ok: boolean;
  exit_code: number;
  output: string;
}

export class VmAgentClient {
  private readonly baseUrl: string;

  constructor(
    host: string,
    port: number,
    private readonly token: string,
  ) {
    this.baseUrl = `http://${host}:${port}`;
  }

  /** Status page URL; the agent swaps the query token for a cookie on first load. */
  webUrl(): string {
    return `${this.baseUrl}/?token=${encodeURIComponent(this.token)}`;
  }

  async getStatus(timeoutMs = 3000): Promise<AgentStatus> {
    const res = await fetch(`${this.baseUrl}/status`, {
      headers: { Authorization: `Bearer ${this.token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`Agent /status returned ${res.status}`);
    }
    return (await res.json()) as AgentStatus;
  }

  async runBackup(timeoutMs = 1_800_000): Promise<AgentBackupResult> {
    const res = await fetch(`${this.baseUrl}/backup`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let parsed: Partial<AgentBackupResult> = {};
    try {
      parsed = JSON.parse(text) as Partial<AgentBackupResult>;
    } catch {
      parsed = { ok: false, exit_code: res.status, output: text };
    }
    return {
      ok: Boolean(parsed.ok && parsed.exit_code === 0),
      exit_code: parsed.exit_code ?? (res.ok ? 0 : res.status),
      output: parsed.output ?? text,
    };
  }
}
