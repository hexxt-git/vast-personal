export interface AgentStatus {
  stage: string;
  error: string | null;
  sunshine_ready: boolean;
  restored?: boolean;
  log_tail?: string[];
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
