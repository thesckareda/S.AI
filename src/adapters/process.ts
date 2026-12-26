// Starting other agents, including npm's .cmd shims on Windows, without a shell string.
import spawn from "cross-spawn";
import type { ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { findProgram, system32 } from "../core/exe.ts";
import type { Detected } from "./types.ts";

export function start(command: string, args: string[], cwd: string, env: Record<string, string> = {}): ChildProcess {
  return spawn(findProgram(command, cwd), args, { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
}

export function stop(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null) return;
  try {
    if (process.platform === "win32") execFileSync(system32("taskkill.exe"), ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" });
    else process.kill(-child.pid, "SIGTERM");
  } catch {}
}

export function lines(child: ChildProcess, onLine: (line: string) => void): void {
  createInterface({ input: child.stdout! }).on("line", onLine);
}

export function detect(command: string, workspace?: string): Promise<Detected> {
  return new Promise((resolve) => {
    let out = "";
    let child: ChildProcess;
    const done = (installed: boolean) => resolve({ installed, command, version: installed ? out.trim().split("\n")[0] : undefined });
    try {
      child = spawn(findProgram(command, workspace), ["--version"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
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
  // .ts in a clone, .js in an installed copy.
  const file = `./hook-bridge.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`;
  const bridge = fileURLToPath(new URL(file, import.meta.url)).replaceAll("\\", "/");
  const node = process.execPath.replaceAll("\\", "/");
  return `"${node}" "${bridge}" ${dialect}`;
}
