import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { runExternalAgent } from "../src/adapters/run.ts";
import { Learning } from "../src/learn/learn.ts";
import { fakeModel } from "../src/models/fake.ts";
import { Proposals } from "../src/proactive/triggers.ts";
import { serveAcp } from "../src/server/acp-agent.ts";
import { preview, QueueApprover } from "../src/server/approvers.ts";
import { serve } from "../src/server/http.ts";
import { connectMcp } from "../src/tools/mcp.ts";
import { harness, temp, writeJson } from "./helpers.ts";

const bin = fileURLToPath(new URL("../bin/sai.js", import.meta.url));
const fakeConfig = { model: "fake", models: { fake: { provider: "fake", model: "fake" } }, sandbox: "none" };

/** A home and workspace where `sai` runs on a scripted model. */
function scripted(steps: unknown[]) {
  const dirs = temp();
  writeJson(join(dirs.home, "config.json"), fakeConfig);
  const script = join(dirs.home, "script.json");
  writeFileSync(script, JSON.stringify(steps));
  return { ...dirs, env: { ...process.env, SAI_HOME: dirs.home, SAI_FAKE_SCRIPT: script } };
}

test("command line: one task end to end, and approval without a terminal means no", () => {
  const { ws, env } = scripted([
    { calls: [{ name: "fs_write", args: { path: "cli.txt", content: "from cli" } }] },
    { calls: [{ name: "shell_run", args: { command: "echo nope > shell.txt" } }] },
    { text: "finished" },
  ]);
  const r = spawnSync(process.execPath, [bin, "run", "do it", "--workspace", ws], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /finished/);
  assert.equal(readFileSync(join(ws, "cli.txt"), "utf8"), "from cli");
  assert.equal(existsSync(join(ws, "shell.txt")), false);
  const verify = spawnSync(process.execPath, [bin, "log", "--verify"], { env, encoding: "utf8" });
  assert.match(verify.stdout, /intact/);
});

test("command line: an agent's shell cannot widen S.AI's permissions", () => {
  const { ws, env } = scripted([]);
  for (const args of [["grant", "add", "shell.run"], ["trust"]]) {
    writeJson(join(ws, ".sai", "config.json"), {});
    const r = spawnSync(process.execPath, [bin, ...args, "--workspace", ws], { env, encoding: "utf8", input: "yes\n" });
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, /terminal/);
  }
});

test("dashboard: only the dashboard token can approve; the API endpoint works", async () => {
  const queue = new QueueApprover();
  const { h, ws } = await harness();
  h.approver = queue;
  h.router.set(fakeModel("fake", (m) => (m.some((x) => x.role === "tool") ? { text: "answered" } : { calls: [{ name: "shell_run", args: { command: "echo hi" } }] })));
  const s = await serve(h, queue, 0);
  const api = async (path: string, token: string, body?: unknown) => {
    const res = await fetch(s.url + path, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: (await res.json()) as any };
  };
  assert.equal((await api("/api/state", "wrong")).status, 401);
  const completion = api("/v1/chat/completions", s.apiToken, { model: "model:fake", messages: [{ role: "user", content: "say hi" }] });
  while (!queue.waiting.size) await new Promise((r) => setTimeout(r, 20));
  const id = [...queue.waiting.keys()][0]!;
  assert.equal((await api(`/api/approvals/${id}`, s.apiToken, { approve: true })).status, 403, "an API client can't approve itself");
  assert.equal((await api("/api/state", s.apiToken)).status, 403);
  const state = (await api("/api/state", s.uiToken)).data;
  assert.match(state.approvals[0].preview, /echo hi/);
  assert.equal((await api(`/api/approvals/${id}`, s.uiToken, { approve: true, payloadHash: "other" })).status, 409);
  assert.equal((await api(`/api/approvals/${id}`, s.uiToken, { approve: false, payloadHash: state.approvals[0].payloadHash })).status, 200);
  assert.equal((await completion).data.choices[0].message.content, "answered");

  // DNS rebinding: a request that names another host is refused.
  const status = await new Promise<number>((resolve) => {
    request(`${s.url}/api/state`, { headers: { host: "attacker.test", authorization: `Bearer ${s.uiToken}` } }, (res) => resolve(res.statusCode!)).end();
  });
  assert.equal(status, 403);
  await s.close();
  await h.close();
  void ws;
});

test("approval previews cannot be repainted by control characters", () => {
  const text = preview({ id: "e", actor: "a", payloadHash: "h", expiresAt: 0, decision: { verdict: "ask", rule: "r", reason: "r" }, action: { name: "n", effect: 5, summary: "s\u001b[2K", args: { a: "x\ry\u202ez" } } });
  assert.equal(/[\u001b\r\u202e]/.test(text), false);
});

test("S.AI as an ACP agent, driven by S.AI's own ACP adapter", async () => {
  const inner = scripted([{ calls: [{ name: "fs_write", args: { path: "via-acp.txt", content: "x" } }] }, { text: "inner done" }]);
  const home = inner.home;
  const outer = await harness([], { user: { agents: { inner: { kind: "acp", command: process.execPath, args: [bin, "acp"], env: { SAI_HOME: home, SAI_FAKE_SCRIPT: inner.env.SAI_FAKE_SCRIPT! } } } } });
  writeJson(join(home, "config.json"), fakeConfig);
  const r = await runExternalAgent(outer.h, "inner", "write it");
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.text, "inner done");
  assert.equal(existsSync(join(outer.ws, "via-acp.txt")), true);
  await outer.h.close();
});

test("ACP agent mode asks the editor before anything risky", async () => {
  const { ws, home } = temp();
  writeJson(join(home, "config.json"), fakeConfig);
  const input = new PassThrough();
  const output = new PassThrough();
  const seen: any[] = [];
  const waiters = new Map<number, (m: any) => void>();
  let buffer = "";
  output.on("data", (c) => {
    buffer += c;
    let at;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      seen.push(msg);
      if (msg.method === "session/request_permission") {
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: "reject" } } })}\n`);
      } else if (msg.id !== undefined) waiters.get(msg.id)?.(msg);
    }
  });
  const served = serveAcp(input, output, {
    dbPath: ":memory:",
    setup: (h) => h.router.set(fakeModel("fake", [{ calls: [{ name: "shell_run", args: { command: "echo x > no.txt" } }] }, { text: "was rejected" }])),
  });
  const call = (id: number, method: string, params: unknown) =>
    new Promise<any>((resolve) => {
      waiters.set(id, resolve);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  assert.equal((await call(1, "initialize", { protocolVersion: 1 })).result.protocolVersion, 1);
  const { sessionId } = (await call(2, "session/new", { cwd: ws, mcpServers: [] })).result;
  const done = await call(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: "go" }] });
  assert.equal(done.result.stopReason, "end_turn");
  assert.ok(seen.some((m) => m.method === "session/request_permission"));
  assert.equal(existsSync(join(ws, "no.txt")), false);
  input.end();
  await served;
});

test("S.AI as an MCP server: gated tools, refused when approval would be needed", async () => {
  const { ws, env } = scripted([]);
  const mcp = await connectMcp({ sai: { command: process.execPath, args: [bin, "mcp", "--workspace", ws], env: { SAI_HOME: env.SAI_HOME! } } });
  assert.deepEqual(mcp.errors, []);
  const ctx = { workspace: ws, config: {} as any, session: "s", provenanceOf: () => 0 as const };
  const tool = (name: string) => mcp.tools.find((t) => t.name === `mcp__sai__${name}`)!;
  await tool("fs_write").run({ path: "m.txt", content: "via mcp" }, ctx);
  assert.equal(readFileSync(join(ws, "m.txt"), "utf8"), "via mcp");
  await assert.rejects(tool("shell_run").run({ command: "echo x > s.txt" }, ctx), /needs approval/);
  assert.equal(existsSync(join(ws, "s.txt")), false);
  assert.equal(tool("fs_write").describe({}, ctx).effect, 5, "a server's tools are risky until configured otherwise");
  await mcp.close();
});

test("proactive: proposes within the attention budget and learns from dismissals", async () => {
  const { h } = await harness();
  const p = new Proposals(h.db, 3);
  const trigger = { name: "weekly", suggest: "Write the report?", task: "write it" };
  const first = p.offer(trigger)!;
  assert.equal(p.offer(trigger), null, "one open proposal per trigger");
  p.resolve(first.id, "dismissed");
  p.resolve(p.offer(trigger)!.id, "dismissed");
  assert.equal(p.offer(trigger), null, "suppressed after two dismissals");
  assert.ok(p.offer({ ...trigger, name: "other" }));
  assert.equal(p.offer({ ...trigger, name: "third" }), null, "daily budget used");
  await h.close();
});

test("learning: nothing changes until approved, and it can be rolled back", async () => {
  const { h, ws, home } = await harness();
  const learning = new Learning(h.db);
  const skill = learning.propose({ kind: "skill", name: "Release Notes", content: "---\nname: release-notes\n---\n1.", evidence: "t", provenance: 1 });
  const file = join(home, "skills", "release-notes", "SKILL.md");
  assert.equal(existsSync(file), false);
  learning.approve(skill, h.memory, ws);
  assert.equal(existsSync(file), true);
  assert.throws(() => learning.approve(skill, h.memory, ws));
  learning.rollback(skill, h.memory);
  assert.equal(existsSync(file), false);
  const pref = learning.propose({ kind: "preference", name: "tone", content: "less salesy", evidence: "t", provenance: 0 });
  learning.approve(pref, h.memory, ws);
  assert.equal(h.memory.list().length, 1);
  learning.rollback(pref, h.memory);
  assert.equal(h.memory.list().length, 0);
  await h.close();
});
