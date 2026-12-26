// Builds dist/ for installed copies, because Node won't strip types inside node_modules.
// It uses Node's own type stripper: npm does not install dev tools for a global
// install from git, so the build can't depend on the TypeScript compiler.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";

process.removeAllListeners("warning"); // the stripper says it is experimental

const root = join(import.meta.dirname, "..");
const src = join(root, "src");
const dist = join(root, "dist");
rmSync(dist, { recursive: true, force: true });

for (const file of readdirSync(src, { recursive: true, withFileTypes: true })) {
  if (!file.isFile() || file.name.endsWith(".d.ts")) continue;
  const from = join(file.parentPath, file.name);
  const to = join(dist, from.slice(src.length + 1));
  mkdirSync(dirname(to), { recursive: true });
  if (!from.endsWith(".ts")) {
    copyFileSync(from, to);
    continue;
  }
  // Relative imports name .ts files; the built copies are .js.
  const code = stripTypeScriptTypes(readFileSync(from, "utf8")).replace(/(\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)(["'])(\.{1,2}\/[^"'\n]+)\.ts\2/g, "$1$2$3.js$2");
  writeFileSync(to.replace(/\.ts$/, ".js"), code);
}
