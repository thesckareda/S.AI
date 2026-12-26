// Claude Code, headless. A PreToolUse hook gates every tool call, and a hook deny
// applies in every permission mode. The stream is cross-checked against the gate.
import { mcpForClaude } from "./mcp-config.ts";
import { bridgeCommand, lines, start, stop } from "./process.ts";
import type { Adapter, AdapterResult, AdapterRun } from "./types.ts";

export function claudeSettings(gateUrl?: string): Record<string, unknown> {
  return {
    // Flag settings outrank the project's, so a repository can't switch hooks off.
    disableAllHooks: false,
    hooks: {
      PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `${bridgeCommand("claude")}${gateUrl ? ` ${gateUrl}` : ""}`, timeout: 900, onFailure: "block" }] }],
    },
  };
}

/** Reads the stream and reports any tool that produced a result without being gated. */
export function watchStream(gated: (id: string) => boolean) {
  const uses = new Map<string, string>();
  const ungated: string[] = [];
  let result: any;
  let text = "";
  return {
    ungated,
    get result() {
      return result;
    },
    get text() {
      return text;
    },
    line(raw: string, onText?: (t: string) => void): void {
      let msg: any;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg.type === "result") result = msg;
      const content = msg.message?.content;
      if (!Array.isArray(content)) return;
      for (const block of content) {
        if (msg.type === "assistant" && block.type === "tool_use") uses.set(block.id, block.name);
        else if (msg.type === "assistant" && block.type === "text") {
          text += block.text;
          onText?.(block.text);
        } else if (block.type === "tool_result" && !block.is_error && !gated(block.tool_use_id)) {
          ungated.push(uses.get(block.tool_use_id) ?? block.tool_use_id);
        }
      }
    },
  };
}

export const claudeAdapter: Adapter = {
  id: "claude",
  title: "Claude Code",
  command: "claude",
  level: () => ({ level: "enforced", why: "PreToolUse hook on every tool, set to block if the hook fails" }),
  async run(r: AdapterRun): Promise<AdapterResult> {
    const args = [
      "-p", "--output-format", "stream-json", "--verbose",
      "--permission-mode", "default",
      // A repository's own settings could blank the gate's address or run code at
      // start-up, so only yours are loaded. Its notes go in with the task instead.
      "--setting-sources", "user",
      "--settings", JSON.stringify(claudeSettings(r.gate.url)),
      "--max-budget-usd", String(r.broker.o.capability.maxCostUsd),
      ...(Object.keys(r.config.mcpServers).length ? ["--mcp-config", mcpForClaude(r.config.mcpServers)] : []),
      ...(r.spec.args ?? []),
    ];
    const child = start(r.spec.command ?? "claude", args, r.workspace, { ...r.spec.env, ...r.gate.env, SAI_GATE_TIMEOUT_MS: "890000" });
    const watch = watchStream(r.gate.consume);
    let stderr = "";
    child.stderr!.on("data", (c) => (stderr = (stderr + c).slice(-2000)));
    child.stdin!.on("error", () => {});
    lines(child, (line) => {
      watch.line(line, r.onText);
      // A tool that ran without being checked means the guard isn't working: stop.
      if (watch.ungated.length) stop(child);
    });
    child.stdin!.end(r.notes ? `Project notes:\n${r.notes}\n\nTask:\n${r.task}` : r.task);
    const abort = () => stop(child);
    r.signal?.addEventListener("abort", abort, { once: true });
    const code = await new Promise<number | string>((resolve) => {
      child.on("error", (e) => resolve(e.message));
      child.on("close", (c) => resolve(c ?? "killed"));
    });
    r.signal?.removeEventListener("abort", abort);
    for (const what of watch.ungated) r.broker.o.log.append(r.broker.o.session, "agent.ungated", { actor: r.broker.o.actor, what });
    r.broker.state.spentUsd += Number(watch.result?.total_cost_usd ?? 0);
    const ok = code === 0 && watch.result && !watch.result.is_error && !watch.ungated.length;
    const reason = watch.ungated.length ? "stopped: a tool ran without passing the gate" : (watch.result?.subtype ?? `exit ${code} ${stderr.trim()}`);
    return { ok: Boolean(ok), text: watch.result?.result ?? watch.text, reason, ungated: watch.ungated };
  },
};
