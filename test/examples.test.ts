// The examples are documentation, so they have to keep working.
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runAgent } from "../src/agent/loop.ts";
import { loadConfig } from "../src/core/config.ts";
import { fakeModel } from "../src/models/fake.ts";
import { harness, temp, writeJson } from "./helpers.ts";

const examples = resolve(import.meta.dirname, "../examples");

test("every example config loads and names models that exist", () => {
  for (const file of readdirSync(join(examples, "config"))) {
    const { home, ws } = temp();
    writeJson(join(home, "config.json"), JSON.parse(readFileSync(join(examples, "config", file), "utf8")));
    const { config, warnings } = loadConfig({ workspace: ws });
    assert.deepEqual(warnings, [], file);
    for (const name of [config.model, ...config.fallback, ...Object.values(config.roles)]) assert.ok(config.models[name], `${file}: ${name}`);
  }
});

test("the example plugin adds a working tool, even copied away from the repository", async () => {
  const copy = join(temp().ws, "word-count.ts");
  copyFileSync(join(examples, "plugin", "word-count.ts"), copy);
  const { h } = await harness([], { user: { plugins: [copy] } });
  writeFileSync(join(h.workspace, "a.txt"), "one two three");
  h.router.set(fakeModel("fake", (m) => (m.at(-1)!.role === "tool" ? { text: m.at(-1)!.content } : { calls: [{ name: "word_count", args: { path: "a.txt" } }] })));
  const r = await runAgent({ harness: h, broker: h.broker("t"), task: "count" });
  assert.equal(r.text, "3");
  await h.close();
});
