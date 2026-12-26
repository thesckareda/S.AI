// The decision point other agents call from their hooks and permission requests.
// Listens on 127.0.0.1 only and needs a per-run token. It can only say yes or no;
// approvals come from the person at S.AI's own prompt, never over this port.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Broker } from "../core/broker.ts";
import { classifyForeignTool } from "../core/classify.ts";
import { E } from "../core/types.ts";
import { newId } from "../core/util.ts";

export interface GateRequest {
  tool: string;
  args: Record<string, unknown>;
  callId?: string;
}

export interface GateAnswer {
  decision: "allow" | "deny";
  reason: string;
}

export interface Gate {
  url: string;
  token: string;
  env: Record<string, string>;
  decide(req: GateRequest): Promise<GateAnswer>;
  allowed(callId: string): boolean;
  /** Whether a guard plugin inside the agent has reported that it is running. */
  loaded(name: string): boolean;
  /** Ids of approved calls that could change something. */
  approvedChanges(): string[];
  count: number;
  close(): Promise<void>;
}

export interface GateOptions {
  agent: string;
  broker: Broker;
  workspace: string;
  readRoots?: string[];
  signal?: AbortSignal;
}

export async function startGate(o: GateOptions): Promise<Gate> {
  const token = randomBytes(32).toString("hex");
  const answers = new Map<string, Promise<GateAnswer>>();
  const allowed = new Set<string>();
  const changes = new Set<string>();
  const loaded = new Set<string>();
  let asked = 0;

  const decide = (req: GateRequest): Promise<GateAnswer> => {
    const callId = req.callId || newId("call");
    const key = `${callId}:${req.tool}:${JSON.stringify(req.args)}`;
    let answer = answers.get(key);
    if (answer) return answer;
    answer = (async (): Promise<GateAnswer> => {
      try {
        const describe = () => classifyForeignTool(o.agent, req.tool, req.args ?? {}, o.workspace, o.readRoots);
        const outcome = await o.broker.authorize(
          describe,
          newId("gate"),
          o.signal,
        );
        if (outcome.status !== "released") return { decision: "deny", reason: `S.AI ${outcome.status} this (${outcome.rule}): ${outcome.reason}` };
        allowed.add(callId);
        if (describe().effect >= E.LOCAL_WRITE) changes.add(callId);
        return { decision: "allow", reason: outcome.reason };
      } catch (err) {
        return { decision: "deny", reason: `S.AI could not check this: ${(err as Error).message}` };
      }
    })();
    answers.set(key, answer);
    asked++;
    return answer;
  };

  const expected = Buffer.from(`Bearer ${token}`);
  const server = createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const given = Buffer.from(req.headers.authorization ?? "");
    if (req.method !== "POST" || req.url !== "/gate" || given.length !== expected.length || !timingSafeEqual(given, expected)) return reply(403, {});
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c) => {
      body += c;
      if (body.length > 8_000_000) req.destroy();
    });
    req.on("end", async () => {
      try {
        const parsed = JSON.parse(body) as GateRequest & { hello?: unknown };
        if (typeof parsed.hello === "string") {
          loaded.add(parsed.hello);
          return reply(200, { ok: true });
        }
        if (typeof parsed.tool !== "string" || !parsed.tool) throw new Error("no tool name");
        reply(200, await decide(parsed));
      } catch (err) {
        reply(400, { decision: "deny", reason: (err as Error).message });
      }
    });
  });
  server.requestTimeout = 0;
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/gate`;

  return {
    url,
    token,
    env: { SAI_GATE_URL: url, SAI_GATE_TOKEN: token },
    decide,
    allowed: (callId) => allowed.has(callId),
    loaded: (name) => loaded.has(name),
    approvedChanges: () => [...changes],
    get count() {
      return asked;
    },
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
