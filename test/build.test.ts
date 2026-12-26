// Installed copies run dist/, so the build has to leave nothing pointing at a missing file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");

test("every relative import in the built package resolves", async () => {
  execFileSync(process.execPath, [join(root, "scripts", "build.mjs")], { stdio: "pipe" });
  const dist = join(root, "dist");
  const files = readdirSync(dist, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".js"));
  assert.ok(files.length > 30);
  for (const file of files) {
    const code = readFileSync(join(dist, file), "utf8");
    for (const [, spec] of code.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      assert.ok(existsSync(new URL(spec!, pathToFileURL(join(dist, file)))), `${file} imports ${spec}`);
    }
  }
  // Loading the command line loads nearly everything else.
  await import(pathToFileURL(join(dist, "cli.js")).href);
  await import(pathToFileURL(join(dist, "agent", "harness.js")).href);
});
