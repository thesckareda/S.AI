// `sai acp`: S.AI as an agent inside editors and gateways that speak ACP
// (Zed, JetBrains, OpenClaw). Approvals go to the client's permission dialog.
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { Harness } from "../agent/harness.ts";
import { runAgent } from "../agent/loop.ts";
import { loadConfig, type LoadOptions } from "../core/config.ts";
import type { Approver } from "../core/types.ts";
import { newId } from "../core/util.ts";
import type { Msg } from "../models/types.ts";
import { preview } from "./approvers.ts";

interface Session {
  harness: Harness;
  history: Msg[];
  abort?: AbortController;
}

export function serveAcp(
  input: Readable = process.stdin,
  output: Writable = process.stdout,
  opts: { flags?: LoadOptions["flags"]; dbPath?: string; setup?: (h: Harness) => void } = {},
): Promise<void> {
  const sessions = new Map<string, Session>();
  const pending = new Map<string, (result: any) => void>();
  const send = (m: Record<string, unknown>) => output.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);

  const approverFor = (sessionId: string): Approver => ({
    ask: (req, signal) =>
      new Promise((resolve) => {
        // An editor's dialog can't collect the typed code, and a gateway may click for you.
        if (req.decision.stepUp) {
          return resolve({ approve: false, payloadHash: req.payloadHash, correction: "destructive actions need `sai run` or the dashboard, where you type a code", by: "system" });
        }
        const id = newId("perm");
        const done = (result: any) => {
          pending.delete(id);
          const approve = result?.outcome?.outcome === "selected" && result.outcome.optionId === "allow";
          resolve({ approve, payloadHash: req.payloadHash, correction: approve ? undefined : "rejected in the editor", by: "acp-client" });
        };
        pending.set(id, done);
        signal?.addEventListener("abort", () => done(undefined), { once: true });
        send({
          id,
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: {
              toolCallId: req.id,
              title: `E${req.action.effect} ${req.action.name}: ${req.decision.reason}`,
              kind: "other",
              status: "pending",
              content: [{ type: "content", content: { type: "text", text: preview(req) } }],
              rawInput: req.action.args,
            },
            options: [
              { optionId: "allow", name: "Allow once", kind: "allow_once" },
              { optionId: "reject", name: "Reject", kind: "reject_once" },
            ],
          },
        });
      }),
  });

  async function handle(method: string, params: any): Promise<unknown> {
    if (method === "initialize") return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] };
    if (method === "session/new") {
      const loaded = loadConfig({ workspace: params.cwd, flags: opts.flags });
      const sessionId = newId("acp");
      const harness = await Harness.create({ workspace: params.cwd, loaded, approver: approverFor(sessionId), dbPath: opts.dbPath });
      opts.setup?.(harness);
      sessions.set(sessionId, { harness, history: [] });
      return { sessionId };
    }
    if (method === "session/prompt") {
      const session = sessions.get(params.sessionId);
      if (!session) throw new Error("unknown session");
      const task = (params.prompt ?? []).map((p: any) => (p.type === "text" ? p.text : (p.resource?.text ?? p.uri ?? ""))).join("\n");
      session.abort = new AbortController();
      const broker = session.harness.broker("sai-acp", { session: params.sessionId });
      const update = (u: unknown) => send({ method: "session/update", params: { sessionId: params.sessionId, update: u } });
      const result = await runAgent({
        harness: session.harness,
        broker,
        task,
        history: session.history,
        signal: session.abort.signal,
        onText: (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
      });
      session.history = result.messages;
      if (!result.ok) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n[stopped: ${result.reason}]` } });
      return { stopReason: session.abort.signal.aborted ? "cancelled" : result.reason === "the model declined" ? "refusal" : result.ok ? "end_turn" : "max_turn_requests" };
    }
    throw Object.assign(new Error("method not found"), { code: -32601 });
  }

  const rl = createInterface({ input });
  rl.on("line", (line) => {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg.method) return pending.get(msg.id)?.(msg.result);
    if (msg.method === "session/cancel") return sessions.get(msg.params?.sessionId)?.abort?.abort();
    if (msg.id === undefined) return;
    handle(msg.method, msg.params).then(
      (result) => send({ id: msg.id, result }),
      (err) => send({ id: msg.id, error: { code: err.code ?? -32603, message: err.message } }),
    );
  });
  return new Promise((resolve) =>
    rl.on("close", async () => {
      for (const s of sessions.values()) {
        s.abort?.abort();
        await s.harness.close().catch(() => {});
      }
      resolve();
    }),
  );
}
