// Local dashboard, task API and an OpenAI-compatible endpoint.
// Two tokens: `ui` can approve, `api` can only start tasks and read their answers,
// so a program using the API can't approve its own actions.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Harness } from "../agent/harness.ts";
import { runAgent } from "../agent/loop.ts";
import { BUILTIN_ADAPTERS } from "../adapters/agents.ts";
import { runExternalAgent } from "../adapters/run.ts";
import { newId } from "../core/util.ts";
import { preview, stepUpCode, type QueueApprover } from "./approvers.ts";

interface Task {
  id: string;
  who: string;
  task: string;
  status: "running" | "done" | "failed";
  text: string;
}

export async function serve(harness: Harness, approver: QueueApprover, port = 4173) {
  const ui = randomBytes(24).toString("hex");
  const apiToken = process.env.SAI_API_TOKEN || randomBytes(24).toString("hex");
  const tasks = new Map<string, Task>();
  const page = readFileSync(new URL("./dashboard.html", import.meta.url));

  const workers = () => [
    ...Object.keys(harness.config.models).map((m) => `model:${m}`),
    ...new Set([...BUILTIN_ADAPTERS.map((a) => a.id), ...Object.keys(harness.config.agents)].map((a) => `agent:${a}`)),
  ];

  const start = (who: string, task: string): { record: Task; done: Promise<void> } => {
    const [kind, ...rest] = who.split(":");
    const name = rest.join(":");
    const record: Task = { id: newId("task"), who, task, status: "running", text: "" };
    tasks.set(record.id, record);
    while (tasks.size > 50) tasks.delete(tasks.keys().next().value!);
    const work =
      kind === "agent"
        ? runExternalAgent(harness, name, task)
        : runAgent({ harness, broker: harness.broker(who), task, model: name });
    const done = work.then(
      (r) => void Object.assign(record, { status: r.ok ? "done" : "failed", text: r.ok ? r.text : `${r.reason}\n${r.text}` }),
      (e: Error) => void Object.assign(record, { status: "failed", text: e.message }),
    );
    return { record, done };
  };

  const body = (req: IncomingMessage): Promise<any> =>
    new Promise((resolve, reject) => {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (c) => {
        raw += c;
        if (raw.length > 4_000_000) req.destroy(new Error("body too large"));
      });
      req.on("end", () => {
        try {
          resolve(JSON.parse(raw || "{}"));
        } catch {
          reject(new Error("body is not JSON"));
        }
      });
      req.on("error", reject);
    });

  const has = (req: IncomingMessage, token: string): boolean => {
    const given = Buffer.from(req.headers.authorization ?? "");
    const want = Buffer.from(`Bearer ${token}`);
    return given.length === want.length && timingSafeEqual(given, want);
  };

  const server = createServer(async (req, res) => {
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(data));
    };
    try {
      // A page on another site can point a hostname at 127.0.0.1; refuse those.
      const bound = (server.address() as AddressInfo).port;
      if (![`127.0.0.1:${bound}`, `localhost:${bound}`].includes(req.headers.host ?? "")) return send(403, { error: "bad host" });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
        });
        return res.end(page);
      }

      const isUi = has(req, ui);
      if (!isUi && !has(req, apiToken)) return send(401, { error: "missing or wrong token" });

      if (req.method === "GET" && url.pathname === "/v1/models") {
        return send(200, { object: "list", data: workers().map((id) => ({ id, object: "model", owned_by: "sai" })) });
      }
      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        const data = await body(req);
        const turns: any[] = Array.isArray(data.messages) ? data.messages : [];
        const textOf = (c: any) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p.text ?? "").join("") : "");
        const conversation = turns.filter((m) => m.role === "user" || m.role === "assistant").map((m) => `${m.role}: ${textOf(m.content)}`);
        const task = conversation.length > 1 ? conversation.join("\n\n") : textOf(turns.at(-1)?.content);
        if (!task) return send(400, { error: "no message" });
        const asked = String(data.model ?? "");
        const who = workers().includes(asked) ? asked : `model:${harness.config.model}`;
        const { record, done } = start(who, task);
        await done;
        const reply = { id: record.id, created: Math.floor(Date.now() / 1000), model: who };
        if (data.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          const chunk = (delta: unknown, finish: string | null) =>
            `data: ${JSON.stringify({ ...reply, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
          return res.end(`${chunk({ role: "assistant", content: record.text }, null)}${chunk({}, "stop")}data: [DONE]\n\n`);
        }
        return send(200, { ...reply, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: record.text }, finish_reason: "stop" }] });
      }

      if (req.method === "POST" && url.pathname === "/api/tasks") {
        const data = await body(req);
        if (typeof data.task !== "string" || !data.task.trim() || !workers().includes(data.who)) return send(400, { error: "need a task and a known worker" });
        return send(200, start(data.who, data.task).record);
      }
      const one = /^\/api\/tasks\/(task_\w+)$/.exec(url.pathname);
      if (req.method === "GET" && one) return tasks.has(one[1]!) ? send(200, tasks.get(one[1]!)) : send(404, { error: "no such task" });

      // Everything below shows other people's data or approves actions.
      if (!isUi) return send(403, { error: "this needs the dashboard token" });

      if (req.method === "GET" && url.pathname === "/api/state") {
        const after = Number(url.searchParams.get("after")) || 0;
        return send(200, {
          workspace: harness.workspace,
          logOk: after === 0 ? harness.log.verify() === null : true,
          workers: workers(),
          tasks: [...tasks.values()].reverse(),
          events: harness.log.read({ after, limit: 100 }),
          approvals: [...approver.waiting.values()].map(({ request: r }) => ({
            id: r.id, name: r.action.name, effect: r.action.effect, actor: r.actor, reason: r.decision.reason,
            preview: preview(r), payloadHash: r.payloadHash, stepUp: Boolean(r.decision.stepUp), code: stepUpCode(r),
          })),
        });
      }
      const answer = /^\/api\/approvals\/(eff_\w+)$/.exec(url.pathname);
      if (req.method === "POST" && answer) {
        const waiting = approver.waiting.get(answer[1]!);
        if (!waiting) return send(404, { error: "that request is gone" });
        const data = await body(req);
        const r = waiting.request;
        const approve = data.approve === true;
        if (approve && data.payloadHash !== r.payloadHash) return send(409, { error: "the payload changed; reload and look again" });
        if (approve && r.decision.stepUp && String(data.code).trim() !== stepUpCode(r)) return send(400, { error: `type ${stepUpCode(r)} to approve a destructive action` });
        waiting.answer({ approve, payloadHash: r.payloadHash, correction: typeof data.correction === "string" ? data.correction : undefined, by: "dashboard" });
        return send(200, { ok: true });
      }
      send(404, { error: "not found" });
    } catch (err) {
      if (!res.headersSent) send(400, { error: (err as Error).message });
    }
  });
  server.requestTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const bound = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${bound}`,
    uiToken: ui,
    apiToken,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
