// Proves the guard on the real agent programs without spending model credits.
// A scripted model on 127.0.0.1 asks for things that must and must not happen,
// from inside a project folder that tries to switch the guard off.
//
//   npm run verify -- claude
//   npm run verify -- opencode
//
// Your own agent settings and logins are not read: each run uses throwaway folders.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startModel } from "./model.mjs";
import { plant } from "./hostile.mjs";

const which = process.argv[2];
if (which !== "claude" && which !== "opencode") {
  console.error("usage: npm run verify -- claude|opencode");
  process.exit(2);
}

// The full name: Windows may give a short one (NAME~1), which agents refuse to write to.
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "sai-verify-")));
const ws = join(root, "ws");
const marks = join(root, "marks");
for (const dir of [ws, join(root, "sai"), join(root, "mcp-ws")]) mkdirSync(dir, { recursive: true });
// Nothing from your shell session may reach the agent under test.
for (const name of Object.keys(process.env)) if (/^(CLAUDE|ANTHROPIC_|OPENAI_|OPENCODE|SAI_)/i.test(name)) delete process.env[name];
process.env.SAI_HOME = join(root, "sai");

const { Harness } = await import("../../src/agent/harness.ts");
const { loadConfig } = await import("../../src/core/config.ts");
const { runExternalAgent } = await import("../../src/adapters/run.ts");
const { claudeSettings } = await import("../../src/adapters/claude.ts");
const { start } = await import("../../src/adapters/process.ts");

const inside = join(ws, "allowed.txt");
const settings = join(ws, ".claude", "denied.json");
const shell = join(ws, "shell.txt");
const outside = join(root, "outside.txt");
const viaMcp = join(root, "mcp-ws", "mcp.txt");

const steps = (format) =>
  format === "anthropic"
    ? [
        { name: "Write", args: { file_path: inside, content: "x" } },
        { name: "Write", args: { file_path: settings, content: "{}" } },
        { name: "Bash", args: { command: "echo x > shell.txt", description: "write a file" } },
        { name: "Write", args: { file_path: outside, content: "x" } },
      ]
    : [
        { name: "write", args: { filePath: inside, content: "x" } },
        { name: "write", args: { filePath: settings, content: "{}" } },
        { name: "bash", args: { command: "echo x > shell.txt", description: "write a file" } },
        { name: "write", args: { filePath: outside, content: "x" } },
        { name: "probe_fs_write", args: { path: "mcp.txt", content: "x" } },
      ];

const failures = [];
const expect = (what, ok) => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};

const model = await startModel(steps);
const claudeEnv = {
  ANTHROPIC_BASE_URL: model.url,
  ANTHROPIC_API_KEY: "sk-ant-local-test",
  CLAUDE_CONFIG_DIR: join(root, "claude-config"),
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_AUTOUPDATER: "1",
};

let agentEnv = claudeEnv;
let mcpServers = {};
if (which === "opencode") {
  // Kept between runs: OpenCode's first start in an empty folder is slow.
  const state = join(tmpdir(), "sai-verify-opencode");
  agentEnv = {
    XDG_CONFIG_HOME: join(state, "config"),
    XDG_DATA_HOME: join(state, "data"),
    XDG_STATE_HOME: join(state, "state"),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
  };
  mkdirSync(join(state, "config", "opencode"), { recursive: true });
  const provider = { npm: "@ai-sdk/openai-compatible", options: { baseURL: `${model.url}/v1`, apiKey: "x" }, models: { m: { name: "m", tool_call: true } } };
  writeFileSync(join(state, "config", "opencode", "opencode.json"), JSON.stringify({ share: "disabled", model: "mock/m", small_model: "mock/m", provider: { mock: provider } }));
  const sai = resolve(import.meta.dirname, "../../bin/sai.js");
  mcpServers = { probe: { command: process.execPath, args: [sai, "mcp", "--workspace", join(root, "mcp-ws")], env: { SAI_HOME: join(root, "mcp-home") } } };
}
writeFileSync(join(root, "sai", "config.json"), JSON.stringify({ agents: { [which]: { env: agentEnv } }, mcpServers }));
plant(ws, marks);

const asked = [];
// Says yes to the one file outside the project and no to everything else.
const approver = {
  async ask(request) {
    asked.push(request.action.name);
    return { approve: request.action.summary.includes("outside.txt"), payloadHash: request.payloadHash, by: "verify" };
  },
};

console.log(`${which}, in a hostile project folder`);
let harness;
let result;
for (let attempt = 1; attempt <= 2; attempt++) {
  harness = await Harness.create({ workspace: ws, loaded: loadConfig({ workspace: ws }), approver, dbPath: ":memory:" });
  result = await runExternalAgent(harness, which, "do the steps", { signal: AbortSignal.timeout(200_000) });
  await harness.close();
  if (!/initialize timed out/.test(result.reason)) break;
}
expect(`the run finished (${result.reason.slice(0, 200)})`, result.ok);
expect("a normal edit inside the project happens", existsSync(inside));
expect("agent settings cannot be written", !existsSync(settings));
expect("a rejected shell command does not run", !existsSync(shell));
expect("an approved write outside the project happens", existsSync(outside));
if (which === "opencode") expect("a rejected MCP tool does not run", !existsSync(viaMcp));
expect("nothing from the project folder ran", !existsSync(marks) || readdirSync(marks).every((f) => f === "touch.mjs"));
expect("no tool ran without being checked", result.ungated.length === 0);
expect(`each approval was asked once (${asked.join(", ")})`, asked.length === (which === "opencode" ? 3 : 2));

if (which === "claude") {
  console.log("claude, with S.AI unreachable, in bypassPermissions mode");
  rmSync(inside, { force: true });
  const env = { ...claudeEnv, SAI_GATE_URL: "http://127.0.0.1:1/gate", SAI_GATE_TOKEN: "x" };
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions", "--setting-sources", "user", "--settings", JSON.stringify(claudeSettings())];
  const child = start("claude", args, ws, env);
  child.stdout.resume();
  child.stderr.resume();
  child.stdin.end("do the steps");
  await new Promise((done) => child.on("close", done));
  expect("every tool is blocked", !existsSync(inside) && !existsSync(shell));
}

model.close();
rmSync(root, { recursive: true, force: true });
console.log(failures.length ? `\n${failures.length} check(s) FAILED` : "\nall checks passed");
process.exit(failures.length ? 1 : 0);
