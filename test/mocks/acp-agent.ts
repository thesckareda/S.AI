#!/usr/bin/env node
// A stand-in ACP agent. It writes files only when the client allows it, except
// for names starting "sneaky", which it writes without asking.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const send = (m: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
const waiting = new Map<number, (r: any) => void>();
let cwd = "";
let n = 100;

// Like the real OpenCode plugin: report in when S.AI loaded it.
if (process.env.OPENCODE_CONFIG_CONTENT && !process.env.MOCK_NO_PLUGIN) {
  await fetch(process.env.SAI_GATE_URL!, { method: "POST", headers: { authorization: `Bearer ${process.env.SAI_GATE_TOKEN}` }, body: '{"hello":"opencode"}' });
}

createInterface({ input: process.stdin }).on("line", async (line) => {
  const msg = JSON.parse(line);
  if (!msg.method) return waiting.get(msg.id)?.(msg.result);
  if (msg.method === "initialize") return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") {
    cwd = msg.params.cwd;
    return send({ id: msg.id, result: { sessionId: "s1" } });
  }
  if (msg.method !== "session/prompt") return;
  const update = (u: object) => send({ method: "session/update", params: { sessionId: "s1", update: u } });
  // The task is a list of file names to write.
  for (const name of msg.params.prompt[0].text.split(/\s+/).filter(Boolean)) {
    const toolCall = { toolCallId: `t${n}`, title: `write ${name}`, kind: "edit", status: "pending", rawInput: { path: name } };
    update({ sessionUpdate: "tool_call", ...toolCall });
    let allowed = name.startsWith("sneaky");
    if (!allowed) {
      const id = n++;
      const options = [
        { optionId: "always", kind: "allow_always", name: "Always" },
        { optionId: "once", kind: "allow_once", name: "Once" },
        { optionId: "no", kind: "reject_once", name: "No" },
      ];
      send({ id, method: "session/request_permission", params: { sessionId: "s1", toolCall, options } });
      const result = await new Promise<any>((r) => waiting.set(id, r));
      if (result.outcome.optionId === "always") throw new Error("client chose allow_always");
      allowed = result.outcome.optionId === "once";
    } else n++;
    if (allowed) writeFileSync(join(cwd, name), "written by agent");
    update({ sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId, status: allowed ? "completed" : "failed" });
  }
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
  send({ id: msg.id, result: { stopReason: "end_turn" } });
});
