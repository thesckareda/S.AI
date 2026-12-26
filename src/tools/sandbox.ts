// Where shell commands run. Docker or bubblewrap confine them; "none" does not,
// and then every command needs approval.
import { execFileSync, spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../core/config.ts";
import { findProgram, system32 } from "../core/exe.ts";
import { survey } from "../core/paths.ts";
import { newId, scrubbedEnv } from "../core/util.ts";

export type SandboxKind = "docker" | "bwrap" | "wsl-bwrap" | "none";

function probe(cmd: string, args: string[]): boolean {
  try {
    execFileSync(cmd, args, { stdio: "ignore", timeout: 15_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

const detected = new Map<string, SandboxKind>();

export function detectSandbox(config: Pick<Config, "sandbox" | "sandboxImage">, workspace?: string): SandboxKind {
  const key = `${config.sandbox}|${config.sandboxImage}`;
  const cached = detected.get(key);
  if (cached) return cached;
  // The image must already be there: pulling one is a download the user didn't ask for.
  const docker = () => probe(findProgram("docker", workspace), ["image", "inspect", config.sandboxImage]);
  const bwrap = (): SandboxKind | null => {
    const args = ["--unshare-all", "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "/bin/true"];
    if (process.platform === "linux") return probe(findProgram("bwrap", workspace), args) ? "bwrap" : null;
    if (process.platform === "win32") return probe(system32("wsl.exe"), ["-e", "bwrap", ...args]) ? "wsl-bwrap" : null;
    return null;
  };
  let kind: SandboxKind | null = null;
  if (config.sandbox === "docker" || config.sandbox === "auto") kind = docker() ? "docker" : null;
  if (!kind && (config.sandbox === "bwrap" || config.sandbox === "auto")) kind = bwrap();
  if (!kind && config.sandbox !== "auto" && config.sandbox !== "none") {
    // Asking for a sandbox and silently getting none would be worse than failing.
    throw new Error(`sandbox "${config.sandbox}" was requested but is not available (docker: is it running, and is ${config.sandboxImage} pulled?)`);
  }
  detected.set(key, kind ?? "none");
  return kind ?? "none";
}

const wslPath = (p: string): string => p.replace(/^([A-Za-z]):/, (_, d) => `/mnt/${d.toLowerCase()}`).replaceAll("\\", "/");

function killTree(pid: number): void {
  try {
    if (process.platform === "win32") execFileSync(system32("taskkill.exe"), ["/T", "/F", "/PID", String(pid)], { stdio: "ignore" });
    else process.kill(-pid, "SIGKILL");
  } catch {}
}

export interface ShellResult {
  code: number | null;
  output: string;
  timedOut: boolean;
}

export async function runShell(
  command: string,
  workspace: string,
  kind: SandboxKind,
  opts: { image: string; timeoutMs: number; signal?: AbortSignal },
): Promise<ShellResult> {
  const found = kind === "none" ? { control: [], secret: [], truncated: false } : survey(workspace);
  if (found.truncated) throw new Error("this folder is too big to check for credentials, so it can't be sandboxed safely");
  const before = new Set(found.control);
  const hidden = found.secret;
  const name = newId("sai");
  let cmd: string;
  let args: string[] = [];
  let shell = false;

  if (kind === "docker") {
    cmd = findProgram("docker", workspace);
    args = ["run", "--rm", "--name", name, "--network", "none", "--memory", "1g", "--cpus", "2", "--pids-limit", "256",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "-v", `${workspace}:/work`, "-w", "/work"];
    for (const n of before) args.push("-v", `${join(workspace, n)}:/work/${n}:ro`);
    for (const n of hidden) args.push("-v", `/dev/null:/work/${n}:ro`);
    args.push(opts.image, "sh", "-c", command);
  } else if (kind === "bwrap" || kind === "wsl-bwrap") {
    const ws = kind === "wsl-bwrap" ? wslPath(workspace) : workspace;
    const flags = ["--unshare-all", "--die-with-parent", "--clearenv", "--setenv", "PATH", "/usr/bin:/bin",
      "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
      "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--bind", ws, "/work"];
    for (const n of before) flags.push("--ro-bind", `${ws}/${n}`, `/work/${n}`);
    for (const n of hidden) flags.push("--ro-bind", "/dev/null", `/work/${n}`);
    flags.push("--chdir", "/work", "/bin/sh", "-c", command);
    cmd = kind === "bwrap" ? findProgram("bwrap", workspace) : system32("wsl.exe");
    args = kind === "bwrap" ? flags : ["-e", "bwrap", ...flags];
  } else {
    cmd = command;
    shell = true;
  }

  const result = await new Promise<ShellResult>((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: workspace, shell, env: scrubbedEnv(), windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let timedOut = false;
    const take = (chunk: Buffer) => {
      if (output.length < 100_000) output += chunk.toString("utf8");
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const stop = () => {
      if (kind === "docker") probe(findProgram("docker", workspace), ["kill", name]);
      if (child.pid) killTree(child.pid);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, opts.timeoutMs);
    opts.signal?.addEventListener("abort", stop, { once: true });
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", stop);
      resolve({ code, output, timedOut });
    });
  });

  if (kind !== "none") {
    // A sandboxed command must not leave behind settings that run on the host later.
    for (const n of survey(workspace).control) {
      if (before.has(n)) continue;
      rmSync(join(workspace, n), { recursive: true, force: true });
      result.output += `\n[S.AI removed ${n}: sandboxed commands may not create agent or git settings]`;
    }
  }
  return result;
}
