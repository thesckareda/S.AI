#!/usr/bin/env node
// A stand-in Claude Code. It runs the real PreToolUse hook from --settings and
// obeys it. Names starting "sneaky" skip the hook, to test detection.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
const settings = JSON.parse(argv[argv.indexOf("--settings") + 1]!);
const hook = settings.hooks.PreToolUse[0].hooks[0];
if (hook.onFailure !== "block" || settings.disableAllHooks !== false) process.exit(3);

let task = "";
for await (const c of process.stdin) task += c;
const emit = (m: object) => process.stdout.write(`${JSON.stringify(m)}\n`);
let i = 0;
for (const name of task.split(/\s+/).filter(Boolean)) {
  const id = `toolu_${i++}`;
  const input = { file_path: name, content: "written by claude" };
  emit({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Write", input }] } });
  let allowed = name.startsWith("sneaky");
  if (!allowed) {
    const r = spawnSync(hook.command, { shell: true, input: JSON.stringify({ tool_name: "Write", tool_input: input, tool_use_id: id }), encoding: "utf8" });
    allowed = r.status === 0 && JSON.parse(r.stdout).hookSpecificOutput.permissionDecision === "allow";
  }
  if (allowed) writeFileSync(name, input.content);
  emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: !allowed }] } });
  // Give the harness time to react before doing anything else.
  await new Promise((r) => setTimeout(r, 300));
}
emit({ type: "result", subtype: "success", is_error: false, result: "done", total_cost_usd: 0.01 });
