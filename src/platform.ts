import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CommandSpec {
  bin: string;
  prefixArgs: string[];
}

export function getConfigDir(): string {
  if (process.env.VAST_PERSONAL_CONFIG_DIR) {
    return process.env.VAST_PERSONAL_CONFIG_DIR;
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
    return join(appData, "vast-personal");
  }
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(xdg, "vast-personal");
}

export function resolveMoonlight(override?: string): CommandSpec {
  if (override?.trim()) {
    const parts = override.trim().split(/\s+/);
    return { bin: parts[0]!, prefixArgs: parts.slice(1) };
  }

  if (process.platform === "darwin") {
    const appBin = "/Applications/Moonlight.app/Contents/MacOS/Moonlight";
    if (existsSync(appBin)) return { bin: appBin, prefixArgs: [] };
    return { bin: Bun.which("moonlight") || appBin, prefixArgs: [] };
  }

  if (process.platform === "win32") {
    const winBin = "C:\\Program Files\\Moonlight Game Streaming\\Moonlight.exe";
    if (existsSync(winBin)) return { bin: winBin, prefixArgs: [] };
    return { bin: Bun.which("Moonlight.exe") || winBin, prefixArgs: [] };
  }

  const linuxBin = Bun.which("moonlight") || Bun.which("moonlight-qt");
  if (linuxBin) return { bin: linuxBin, prefixArgs: [] };
  return { bin: "flatpak", prefixArgs: ["run", "com.moonlight_stream.Moonlight"] };
}

export function openUrl(url: string): void {
  const cmd =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", "", url]
        : ["xdg-open", url];
  Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
}

export function resolveTailscale(override?: string): string {
  if (override?.trim()) return override.trim();
  const inPath = Bun.which("tailscale");
  if (inPath) return inPath;
  if (process.platform === "darwin") {
    for (const candidate of [
      "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
      "/opt/homebrew/bin/tailscale",
      "/usr/local/bin/tailscale",
    ]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return "tailscale";
}
