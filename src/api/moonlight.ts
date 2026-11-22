import { resolveMoonlight } from "../platform.ts";

export async function launchMoonlight(
  host: string,
  appName = "Desktop",
  overridePath?: string,
  quiet = false,
): Promise<number> {
  const { bin, prefixArgs } = resolveMoonlight(overridePath);
  const cmd = [bin, ...prefixArgs, "stream", host, appName, "--quit-after"];
  const stdio = quiet ? "ignore" : "inherit";
  const proc = Bun.spawn(cmd, {
    stdin: stdio,
    stdout: stdio,
    stderr: stdio,
  });
  return await proc.exited;
}
