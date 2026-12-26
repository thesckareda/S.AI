import { classifyCommand } from "../core/classify.ts";
import { T } from "../core/types.ts";
import { redact } from "../core/util.ts";
import { detectSandbox, runShell } from "./sandbox.ts";
import { object, type Tool } from "./types.ts";

export const shellTool: Tool = {
  name: "shell_run",
  description:
    "Run a shell command in the workspace. In a sandbox there is no network and the shell is sh; " +
    `without one the host shell is ${process.platform === "win32" ? "cmd.exe" : "sh"} and each command needs the user's approval.`,
  schema: object({ command: { type: "string" }, timeout_seconds: { type: "integer" } }, ["command"]),
  describe(a, ctx) {
    const kind = detectSandbox(ctx.config, ctx.workspace);
    const c = classifyCommand(String(a.command), kind !== "none");
    return {
      name: "shell.run",
      effect: c.fetchExec ? 6 : c.effect,
      args: a,
      summary: `[${kind === "none" ? "NOT sandboxed" : kind}] ${String(a.command)}`,
      flags: c.flags,
    };
  },
  output: (_a, ctx) => (detectSandbox(ctx.config, ctx.workspace) === "none" ? T.UNTRUSTED : T.THIRD_PARTY),
  async run(a, ctx) {
    const seconds = Math.min(Math.max(Number(a.timeout_seconds ?? 120), 1), 600);
    const r = await runShell(String(a.command), ctx.workspace, detectSandbox(ctx.config, ctx.workspace), {
      image: ctx.config.sandboxImage,
      timeoutMs: seconds * 1000,
      signal: ctx.signal,
    });
    return redact(`${r.output}${r.timedOut ? `\n[timed out after ${seconds}s]` : ""}\n[exit ${r.code ?? "killed"}]`);
  },
};
