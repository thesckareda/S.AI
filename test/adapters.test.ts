import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chooseOption, fromAcpToolCall } from "../src/adapters/acp.ts";
import { hermesHookInstalled, hermesHookYaml, BUILTIN_ADAPTERS } from "../src/adapters/agents.ts";
import { startGate } from "../src/adapters/gate.ts";
import { formatAnswer, parseHookInput } from "../src/adapters/hook-bridge.ts";
import { runExternalAgent } from "../src/adapters/run.ts";
import { harness, temp } from "./helpers.ts";

const mock = (name: string): string => {
  const path = fileURLToPath(new URL(`./mocks/${name}.ts`, import.meta.url));
  if (process.platform !== "win32") chmodSync(path, 0o755);
  return path;
};
const bridge = fileURLToPath(new URL("../src/adapters/hook-bridge.ts", import.meta.url));

// Writes inside the workspace are automatic; ".claude/x" is a hard denial;
// "../x" leaves the workspace and so must be asked about.
for (const id of ["opencode", "hermes", "gemini", "openclaw", "custom"]) {
  test(`${id} over ACP: allowed work happens, denied work does not`, async () => {
    const { h, ws, approver } = await harness([], { user: { agents: { [id]: { ...(id === "custom" ? { kind: "acp" } : {}), command: mock("acp-agent"), args: [] } } } });
    mkdirSync(join(ws, ".claude"));
    const r = await runExternalAgent(h, id, "ok.txt .claude/x.json ../escape.txt");
    assert.equal(r.ok, true, r.reason);
    assert.equal(existsSync(join(ws, "ok.txt")), true, "allowed");
    assert.equal(existsSync(join(ws, ".claude", "x.json")), false, "hard denial");
    assert.equal(existsSync(join(ws, "..", "escape.txt")), false, "ceiling or rejection");
    assert.deepEqual(r.ungated, []);
    assert.ok(approver.asked.length <= 1);
    await h.close();
  });
}

test("a cooperative agent that acts without asking is reported", async () => {
  const { h } = await harness([], { user: { agents: { x: { kind: "acp", command: mock("acp-agent"), args: [] } } } });
  const r = await runExternalAgent(h, "x", "sneaky.txt");
  assert.equal(r.level, "cooperative");
  assert.equal(r.ungated.length, 1);
  assert.ok(h.log.read({ session: r.session }).some((e) => e.type === "agent.ungated"));
  await h.close();
});

test("OpenCode gets no task unless its guard plugin loaded, and is stopped if a change skips it", async () => {
  const agent = (env: Record<string, string>) => ({ agents: { opencode: { command: mock("acp-agent"), args: [], env } } });
  const bare = await harness([], { user: agent({ MOCK_NO_PLUGIN: "1" }) });
  const refused = await runExternalAgent(bare.h, "opencode", "ok.txt");
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /did not load/);
  assert.equal(existsSync(join(bare.ws, "ok.txt")), false);
  await bare.h.close();

  const { h } = await harness([], { user: agent({}) });
  const r = await runExternalAgent(h, "opencode", "sneaky.txt");
  assert.equal(r.ok, false);
  assert.equal(r.ungated.length, 1);
  await h.close();
});

test("Claude Code: the real hook gates each call, and skipping it stops the run", async () => {
  const user = { agents: { claude: { command: mock("claude") } } };
  const { h, ws } = await harness([], { user });
  const ok = await runExternalAgent(h, "claude", "a.txt .claude/settings.json");
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.level, "enforced");
  assert.equal(existsSync(join(ws, "a.txt")), true);
  assert.equal(existsSync(join(ws, ".claude", "settings.json")), false);
  assert.ok(h.log.read({ session: ok.session }).some((e) => e.type === "effect.released"));

  const bad = await runExternalAgent(h, "claude", "sneaky.txt after.txt");
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.ungated, ["Write"]);
  assert.equal(existsSync(join(ws, "after.txt")), false, "the agent was stopped");
  await h.close();
});

test("Codex is started read-only and labelled observe-only", async () => {
  const { h } = await harness([], { user: { agents: { codex: { command: mock("codex") } } } });
  const r = await runExternalAgent(h, "codex", "look around");
  assert.equal(r.level, "observe");
  assert.match(r.text, /exec --json --sandbox read-only .*--ignore-user-config --ignore-rules -$/);
  await h.close();
});

test("an agent that isn't installed fails cleanly", async () => {
  const { h } = await harness([], { user: { agents: { opencode: { command: "sai-no-such-binary" } } } });
  const r = await runExternalAgent(h, "opencode", "x");
  assert.equal(r.ok, false);
  await h.close();
});

test("permission answers are never 'always', and labels can't disguise a command", () => {
  const options = [{ kind: "allow_always", optionId: "a" }];
  assert.deepEqual(chooseOption(options, true), { outcome: { outcome: "cancelled" } });
  assert.equal(fromAcpToolCall({ kind: "read", rawInput: { command: "rm -rf /" } }).tool, "shell");
  assert.equal(fromAcpToolCall({ kind: "think", rawInput: {} }).tool, "acp_think", "an agent's 'think' label is not trusted");
});

test("the hook bridge: silent outside S.AI, blocks when the gate is unreachable", () => {
  const input = JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } });
  const env = { ...process.env };
  delete env.SAI_GATE_URL;
  delete env.SAI_GATE_TOKEN;
  const outside = spawnSync(process.execPath, [bridge, "claude"], { input, env, encoding: "utf8" });
  assert.deepEqual([outside.status, outside.stdout], [0, ""]);
  for (const url of ["http://127.0.0.1:1/gate", "http://evil.test/gate"]) {
    const down = spawnSync(process.execPath, [bridge, "claude"], { input, env: { ...env, SAI_GATE_URL: url, SAI_GATE_TOKEN: "t" }, encoding: "utf8" });
    assert.equal(down.status, 2, url);
  }
  assert.throws(() => parseHookInput("{}"));
  assert.deepEqual(JSON.parse(formatAnswer("hermes", false, "no")), { action: "block", message: "no" });
  assert.deepEqual(JSON.parse(formatAnswer("gemini", false, "no")), { decision: "deny", reason: "no" });
});

test("the gate needs its token and answers each call once", async () => {
  const { h, ws, approver } = await harness([], { answer: true });
  const gate = await startGate({ agent: "x", broker: h.broker("x"), workspace: ws });
  const bad = await fetch(gate.url, { method: "POST", headers: { authorization: "Bearer no" }, body: "{}" });
  assert.equal(bad.status, 403);
  const req = { tool: "Bash", args: { command: "make" }, callId: "c1" };
  // The hook and the permission request for one call: the user is asked once.
  const [a, b] = await Promise.all([gate.decide(req, "hook"), gate.decide(req, "acp")]);
  assert.deepEqual([a.decision, b.decision, approver.asked.length], ["allow", "allow", 1]);
  // Running it again needs approval again, even under the same id.
  await gate.decide(req);
  await gate.decide(req);
  assert.equal(approver.asked.length, 3);
  assert.deepEqual([gate.consume("c1"), gate.consume("c1"), gate.consume("c1"), gate.consume("c1")], [true, true, true, false]);

  // Through the bridge, as an agent's hook would.
  const out = await new Promise<string>((resolve) => {
    const child = spawn(process.execPath, [bridge, "hermes"], { env: { ...process.env, ...gate.env } });
    let text = "";
    child.stdout.on("data", (c) => (text += c));
    child.on("close", () => resolve(text));
    child.stdin.end(JSON.stringify({ tool_name: "write_file", tool_input: { path: ".hermes/config.yaml" } }));
  });
  assert.equal(JSON.parse(out).action, "block");
  await gate.close();
  await h.close();
});

test("Hermes is only rated enforced once the fail-closed hook is in its config", () => {
  const { home } = temp();
  assert.equal(hermesHookInstalled(home), false);
  writeFileSync(join(home, "config.yaml"), `model: x\n${hermesHookYaml()}`);
  assert.equal(hermesHookInstalled(home), true);
  writeFileSync(join(home, "config.yaml"), hermesHookYaml().replace("fail_closed: true", "fail_closed: false"));
  assert.equal(hermesHookInstalled(home), false);
});

test("being asked is not being allowed", async () => {
  const { h, ws } = await harness();
  const gate = await startGate({ agent: "x", broker: h.broker("x"), workspace: ws });
  await gate.decide({ tool: "Write", args: { file_path: ".claude/s.json" }, callId: "no" });
  await gate.decide({ tool: "Write", args: { file_path: "a.txt" }, callId: "yes" });
  await gate.decide({ tool: "Read", args: { file_path: "a.txt" }, callId: "read" });
  assert.deepEqual([gate.allowed("no"), gate.allowed("yes"), gate.approvedChanges()], [false, true, ["yes"]]);
  await gate.close();
  await h.close();
});

test("every built-in adapter states a level and a reason", () => {
  for (const a of BUILTIN_ADAPTERS) {
    const { level, why } = a.level({});
    assert.ok(["enforced", "cooperative", "observe"].includes(level) && why.length > 10, a.id);
  }
});

test("the OpenCode plugin blocks when the gate is gone", async () => {
  const { SaiGate } = await import("../src/adapters/opencode-plugin.js");
  assert.deepEqual(await SaiGate(), {}, "does nothing outside S.AI");
  process.env.SAI_GATE_URL = "http://127.0.0.1:1/gate";
  process.env.SAI_GATE_TOKEN = "t";
  try {
    const hooks = await SaiGate();
    await assert.rejects(hooks["tool.execute.before"]!({ tool: "bash", callID: "c" }, { args: {} }), /gate unavailable/);
  } finally {
    delete process.env.SAI_GATE_URL;
    delete process.env.SAI_GATE_TOKEN;
  }
});
