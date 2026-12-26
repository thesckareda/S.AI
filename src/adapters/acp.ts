// Agent Client Protocol v1: JSON-RPC over the agent's stdin and stdout.
// The agent decides when to ask permission, so this alone is never "enforced".
import type { McpServerSpec } from "../core/config.ts";
import { canonical, clip } from "../core/util.ts";
import { lines, start, stop } from "./process.ts";
import type { AdapterResult, AdapterRun } from "./types.ts";

const TOOL_FOR_KIND: Record<string, string> = {
  read: "read", edit: "edit", delete: "delete_file", move: "move_file", search: "grep_search", execute: "shell", fetch: "webfetch",
};

/** An ACP tool call as a tool name and arguments the classifier understands. */
export function fromAcpToolCall(call: any): { tool: string; args: Record<string, unknown> } {
  const raw = call?.rawInput && typeof call.rawInput === "object" ? { ...call.rawInput } : {};
  // Every place the call says it touches is judged, not just the first.
  const locations = (call?.locations ?? []).map((l: any) => l?.path).filter(Boolean);
  if (locations.length) raw.locations = locations;
  // A command is a command, whatever the agent labelled it.
  if (raw.command !== undefined || raw.cmd !== undefined) return { tool: "shell", args: raw };
  const tool = TOOL_FOR_KIND[call?.kind] ?? `acp_${String(call?.kind ?? "other")}`;
  return { tool, args: Object.keys(raw).length ? raw : { title: String(call?.title ?? "") } };
}

/** Only ever answer "once": an "always" answer would stop the agent asking. */
export function chooseOption(options: any[], allow: boolean): { outcome: Record<string, unknown> } {
  const option = options?.find((o) => o.kind === (allow ? "allow_once" : "reject_once")) ?? (allow ? undefined : options?.find((o) => o.kind === "reject_always"));
  return { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } };
}

export function mcpForAcp(servers: Record<string, McpServerSpec>): unknown[] {
  return Object.entries(servers)
    .filter(([, s]) => s.command)
    .map(([name, s]) => ({ name, command: s.command, args: s.args ?? [], env: Object.entries(s.env ?? {}).map(([n, value]) => ({ name: n, value })) }));
}

export interface AcpOptions {
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** Give the agent the configured MCP servers. */
  shareMcp: boolean;
  /**
   * Name of the guard plugin inside the agent. It must report in before the task
   * is sent, it sees every call under the same id as ACP, and a change it did
   * not allow stops the agent.
   */
  guard?: string;
  /** Stop after initialize + session/new: proves the wiring without a model call. */
  handshakeOnly?: boolean;
}

export async function runAcp(r: AdapterRun, o: AcpOptions): Promise<AdapterResult & { info?: any }> {
  const child = start(o.command, o.args, r.workspace, { ...(r.spec.env ?? {}), ...o.env, ...r.gate.env });
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  const calls = new Map<string, any>();
  const ungated: string[] = [];
  const finished: [id: string, what: string][] = [];
  const checked = new Set<string>();
  let nextId = 1;
  let text = "";
  let stderr = "";
  let exited = false;
  child.stderr!.on("data", (c) => (stderr = (stderr + c).slice(-2000)));

  const send = (message: Record<string, unknown>) => {
    if (!exited) child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  const call = (method: string, params: unknown, timeoutMs?: number): Promise<any> =>
    new Promise((resolve, reject) => {
      if (exited) return reject(new Error("the agent exited"));
      const id = nextId++;
      const timer = timeoutMs ? setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs) : undefined;
      pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      send({ id, method, params });
    });
  const fail = (reason: string) => {
    for (const p of pending.values()) p.reject(new Error(reason));
    pending.clear();
  };
  child.on("error", (err) => ((exited = true), fail(`could not start ${o.command}: ${err.message}`)));
  child.on("exit", (code) => ((exited = true), fail(`the agent exited (${code}) ${stderr.trim()}`)));
  child.stdin!.on("error", () => {});

  const onRequest = async (msg: any) => {
    if (msg.method !== "session/request_permission") {
      return send({ id: msg.id, error: { code: -32601, message: "not supported" } });
    }
    const asked = msg.params?.toolCall ?? {};
    const known = { ...calls.get(asked.toolCallId), ...asked };
    const { tool, args } = fromAcpToolCall(known);
    // The guard already decided this very call; don't ask the user twice.
    const answer = o.guard && r.gate.allowed(known.toolCallId) ? { decision: "allow" } : await r.gate.decide({ tool, args, callId: known.toolCallId }, "acp");
    send({ id: msg.id, result: chooseOption(msg.params?.options ?? [], answer.decision === "allow") });
  };

  const onUpdate = (update: any) => {
    if (!update) return;
    if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
      text += update.content.text;
      r.onText?.(update.content.text);
      return;
    }
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
    // A newly announced call may reuse an earlier id; it needs its own check.
    if (update.sessionUpdate === "tool_call") {
      calls.delete(update.toolCallId);
      checked.delete(update.toolCallId);
    }
    const merged = { ...calls.get(update.toolCallId), ...Object.fromEntries(Object.entries(update).filter(([, v]) => v != null)) };
    calls.set(update.toolCallId, merged);
    const mutating = !["read", "search", "think", "switch_mode"].includes(merged.kind);
    if (merged.status !== "completed" || !mutating || checked.has(update.toolCallId)) return;
    checked.add(update.toolCallId);
    const what = `${merged.kind ?? "other"}: ${clip(String(merged.title ?? canonical(merged.rawInput ?? {})), 120)}`;
    if (!o.guard) finished.push([update.toolCallId, what]);
    else if (!r.gate.consume(update.toolCallId)) {
      report(what);
      stop(child);
    }
  };

  const report = (what: string) => {
    ungated.push(what);
    r.broker.o.log.append(r.broker.o.session, "agent.ungated", { actor: r.broker.o.actor, what });
  };

  // Some agents number calls differently over ACP than in their hooks, so match
  // by id first and then count: each approval covers one finished change.
  const checkUngated = () => {
    const spare = r.gate.approvedChanges();
    const unmatched = finished.filter(([id]) => {
      const at = spare.indexOf(id);
      if (at >= 0) spare.splice(at, 1);
      return at < 0 && !r.gate.consume(id);
    });
    for (const [, what] of unmatched.slice(spare.length)) report(what);
    finished.length = 0;
  };

  lines(child, (line) => {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.method) return void onRequest(msg).catch(() => send({ id: msg.id, result: { outcome: { outcome: "cancelled" } } }));
    if (msg.id !== undefined) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p?.reject(new Error(msg.error.data?.message ?? msg.error.message ?? "agent error"));
      else p?.resolve(msg.result);
      return;
    }
    if (msg.method === "session/update") onUpdate(msg.params?.update);
  });

  const abort = () => stop(child);
  r.signal?.addEventListener("abort", abort, { once: true });
  try {
    const init = await call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, 90_000);
    if (init?.protocolVersion !== 1) throw new Error(`the agent speaks ACP v${init?.protocolVersion}, S.AI speaks v1`);
    const session = await call("session/new", { cwd: r.workspace, mcpServers: o.shareMcp ? mcpForAcp(r.config.mcpServers) : [] }, 90_000);
    if (o.guard) {
      for (let waited = 0; !r.gate.loaded(o.guard) && waited < 15_000; waited += 100) await new Promise((done) => setTimeout(done, 100));
      if (!r.gate.loaded(o.guard)) throw new Error("S.AI's guard plugin did not load in the agent, so the task was not sent");
    }
    if (o.handshakeOnly) return { ok: true, text: "", reason: "handshake ok", ungated, info: { init, session } };
    const done = await call("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: r.task }] });
    if (o.guard && ungated.length) return { ok: false, text, reason: "a tool ran without being checked", ungated };
    const ok = done?.stopReason === "end_turn";
    return { ok, text, reason: done?.stopReason ?? "unknown", ungated };
  } catch (err) {
    return { ok: false, text, reason: (err as Error).message, ungated };
  } finally {
    checkUngated();
    r.signal?.removeEventListener("abort", abort);
    exited = true;
    child.stdin!.end();
    stop(child);
  }
}
