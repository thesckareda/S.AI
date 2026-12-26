// The other agents. To add an ACP agent you only need config:
//   "agents": { "name": { "kind": "acp", "command": "my-agent", "args": ["acp"] } }
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import type { AgentSpec } from "../core/config.ts";
import { runAcp } from "./acp.ts";
import { claudeAdapter } from "./claude.ts";
import { bridgeCommand, lines, start, stop } from "./process.ts";
import type { Adapter, AdapterRun, Level } from "./types.ts";

export const hermesHome = (): string =>
  process.env.HERMES_HOME || (process.platform === "win32" ? join(process.env.LOCALAPPDATA ?? homedir(), "hermes") : join(homedir(), ".hermes"));

export function hermesHookYaml(): string {
  const command = JSON.stringify(bridgeCommand("hermes"));
  return `hooks:\n  pre_tool_call:\n    # sai-gate: does nothing unless S.AI started this run\n    - command: ${command}\n      timeout: 300\n      fail_closed: true\n`;
}

export function hermesHookInstalled(home = hermesHome()): boolean {
  try {
    const text = readFileSync(join(home, "config.yaml"), "utf8");
    const bridge = bridgeCommand("hermes");
    return text.includes("sai-gate") && text.includes("fail_closed: true") && text.replaceAll("\\\"", "\"").includes(bridge);
  } catch {
    return false;
  }
}

function acpAdapter(o: {
  id: string;
  title: string;
  command: string;
  args: string[] | (() => string[]);
  level: (spec: AgentSpec) => { level: Level; why: string };
  env?: () => { env: Record<string, string>; cleanup?: () => void };
  guard?: string;
}): Adapter {
  return {
    id: o.id,
    title: o.title,
    command: o.command,
    level: o.level,
    async run(r: AdapterRun) {
      const extra = o.env?.();
      try {
        return await runAcp(r, {
          command: r.spec.command ?? o.command,
          // Configured args replace the defaults, so a wrapper or a newer CLI can be used.
          args: r.spec.args ?? (typeof o.args === "function" ? o.args() : o.args),
          env: extra?.env,
          guard: o.guard,
          // MCP tools only go to agents whose calls we can all see.
          shareMcp: o.level(r.spec).level === "enforced",
        });
      } finally {
        extra?.cleanup?.();
      }
    },
  };
}

export const hermesAdapter = acpAdapter({
  id: "hermes",
  title: "Hermes Agent",
  command: "hermes",
  env: () => ({ env: { HERMES_ENABLE_PROJECT_PLUGINS: "" } }),
  // --accept-hooks approves every hook in your config, so it is only passed when
  // S.AI's own hook is there and needs it (ACP has no prompt to approve it with).
  args: () => (hermesHookInstalled() ? ["acp", "--accept-hooks"] : ["acp"]),
  level: () =>
    hermesHookInstalled()
      ? { level: "enforced", why: "fail-closed pre_tool_call hook installed" }
      : { level: "cooperative", why: "run `sai adapters install hermes` to add the blocking hook" },
});

export const opencodeAdapter = acpAdapter({
  id: "opencode",
  title: "OpenCode",
  command: "opencode",
  args: ["acp"],
  level: () => ({ level: "enforced", why: "plugin hook on every tool; the task is only sent once the plugin reports in" }),
  guard: "opencode",
  env: () => ({
    env: {
      // A repository's own OpenCode config can carry plugins and servers that run
      // at start-up, before anything asks S.AI. Your own config still applies.
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        plugin: [pathToFileURL(fileURLToPath(new URL("./opencode-plugin.js", import.meta.url))).href],
        permission: { edit: "ask", bash: "ask", webfetch: "ask" },
      }),
    },
  }),
});

export function geminiSettings(): Record<string, unknown> {
  return {
    hooksConfig: { enabled: true },
    hooks: { BeforeTool: [{ matcher: ".*", hooks: [{ type: "command", name: "sai-gate", command: bridgeCommand("gemini"), timeout: 900_000 }] }] },
  };
}

export const geminiAdapter = acpAdapter({
  id: "gemini",
  title: "Gemini CLI",
  command: "gemini",
  args: ["--acp", "--approval-mode", "default"],
  level: () => ({ level: "cooperative", why: "BeforeTool hook is added, but Gemini lets a tool run if a hook cannot start" }),
  env: () => {
    const dir = mkdtempSync(join(tmpdir(), "sai-gemini-"));
    const file = join(dir, "settings.json");
    writeFileSync(file, JSON.stringify(geminiSettings()));
    return { env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: file }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  },
});

export const openclawAdapter = acpAdapter({
  id: "openclaw",
  title: "OpenClaw (Clawdbot)",
  command: "openclaw",
  args: ["acp"],
  level: () => ({ level: "cooperative", why: "forwards exec approvals only; tested against a mock, not a real install" }),
});

export const genericAcp = (id: string): Adapter =>
  acpAdapter({
    id,
    title: id,
    command: id,
    args: [],
    level: () => ({ level: "cooperative", why: "generic ACP agent: it decides when to ask" }),
  });

export const codexAdapter: Adapter = {
  id: "codex",
  title: "Codex CLI",
  command: "codex",
  level: () => ({ level: "observe", why: "no approval channel in exec mode, so it is started in Codex's read-only sandbox" }),
  async run(r) {
    const args = ["exec", "--json", "--sandbox", "read-only", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules", ...(r.spec.args ?? []), "-"];
    const child = start(r.spec.command ?? "codex", args, r.workspace, r.spec.env);
    let text = "";
    let stderr = "";
    let error = "";
    child.stderr!.on("data", (c) => (stderr = (stderr + c).slice(-2000)));
    child.stdin!.on("error", () => {});
    lines(child, (line) => {
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      const item = msg.item;
      if (msg.type === "item.completed" && item?.type === "agent_message") {
        text += item.text;
        r.onText?.(item.text);
      } else if (msg.type === "item.completed" && item) {
        r.broker.o.log.append(r.broker.o.session, "agent.observed", { actor: r.broker.o.actor, type: item.type, command: item.command });
      } else if (msg.type === "turn.failed" || msg.type === "error") error = msg.error?.message ?? msg.message ?? "failed";
    });
    child.stdin!.end(r.task);
    const abort = () => stop(child);
    r.signal?.addEventListener("abort", abort, { once: true });
    const code = await new Promise<number | string>((resolve) => {
      child.on("error", (e) => resolve(e.message));
      child.on("close", (c) => resolve(c ?? "killed"));
    });
    r.signal?.removeEventListener("abort", abort);
    return { ok: code === 0 && !error, text, reason: error || (code === 0 ? "finished" : `exit ${code} ${stderr.trim()}`), ungated: [] };
  },
};

export const BUILTIN_ADAPTERS: Adapter[] = [claudeAdapter, opencodeAdapter, hermesAdapter, codexAdapter, geminiAdapter, openclawAdapter];
