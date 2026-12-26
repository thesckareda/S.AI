// Starting other agents, including npm's .cmd shims on Windows, without a shell string.
import spawn from "cross-spawn";
import type { ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Detected } from "./types.ts";

export function start(command: string, args: string[], cwd: string, env: Record<string, string> = {}): ChildProcess {
  return spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
}

export function stop(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null) return;
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" });
    else process.kill(-child.pid, "SIGTERM");
  } catch {}
}

export function lines(child: ChildProcess, onLine: (line: string) => void): void {
  createInterface({ input: child.stdout! }).on("line", onLine);
}

export function detect(command: string): Promise<Detected> {
  return new Promise((resolve) => {
    let out = "";
    let child: ChildProcess;
    const done = (installed: boolean) => resolve({ installed, command, version: installed ? out.trim().split("\n")[0] : undefined });
    try {
      child = spawn(command, ["--version"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    } catch {
      return done(false);
    }
    const timer = setTimeout(() => {
      stop(child);
      done(false);
    }, 30_000);
    child.stdout!.on("data", (c) => (out += c));
    child.on("error", () => {
      clearTimeout(timer);
      done(false);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done(code === 0);
    });
  });
}

/** The command line another tool runs to reach the gate. Quoted for bash, cmd and shlex alike. */
export function bridgeCommand(dialect: string): string {
  const bridge = fileURLToPath(new URL("./hook-bridge.ts", import.meta.url)).replaceAll("\\", "/");
  const node = process.execPath.replaceAll("\\", "/");
  return `"${node}" "${bridge}" ${dialect}`;
}
