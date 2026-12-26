import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { inspectPath, type PathInfo } from "../core/paths.ts";
import { E, T, type Action, type Effect } from "../core/types.ts";
import { clip, redact } from "../core/util.ts";
import { object, type Tool, type ToolContext } from "./types.ts";

const MAX_READ = 100_000;
const SKIP = new Set(["node_modules", ".git", "dist", "build", "target", ".venv", "__pycache__"]);

const look = (ctx: ToolContext, path: unknown): PathInfo => inspectPath(ctx.workspace, String(path ?? "."), ctx.config.readRoots);

function readAction(name: string, args: Record<string, unknown>, ctx: ToolContext): Action {
  const info = look(ctx, args.path);
  return {
    name,
    effect: E.PRIVATE_READ,
    args,
    summary: `read ${info.path}`,
    flags: { selfModify: info.private, outsideWorkspace: !info.inside, readsSecret: info.secret },
  };
}

function writeAction(name: string, args: Record<string, unknown>, ctx: ToolContext, preview: string): Action {
  const info = look(ctx, args.path);
  // Writes are only ever allowed outside read roots when they are in the workspace itself.
  const inside = inspectPath(ctx.workspace, String(args.path)).inside;
  const effect: Effect = inside ? E.LOCAL_WRITE : E.EXTERNAL_IRREVERSIBLE;
  return {
    name,
    effect,
    args,
    summary: `${preview} ${info.path}`,
    flags: { selfModify: info.control, outsideWorkspace: !inside },
  };
}

const trustOf = (ctx: ToolContext, path: unknown) => (look(ctx, path).inside ? T.THIRD_PARTY : T.UNTRUSTED);

function* walk(root: string, depth = 0): Generator<string> {
  if (depth > 12) return;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    // Symlinks are skipped so a search can't wander out of the workspace.
    if (e.isSymbolicLink() || SKIP.has(e.name)) continue;
    const full = join(root, e.name);
    if (e.isDirectory()) yield* walk(full, depth + 1);
    else if (e.isFile()) yield full;
  }
}

export const fsTools: Tool[] = [
  {
    name: "fs_read",
    description: "Read a text file. Use offset and limit (line numbers) for large files.",
    schema: object({ path: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" } }, ["path"]),
    describe: (a, ctx) => readAction("fs.read", a, ctx),
    output: (a, ctx) => trustOf(ctx, a.path),
    async run(a, ctx) {
      const info = look(ctx, a.path);
      if (statSync(info.path).size > 5_000_000) throw new Error("file is larger than 5 MB");
      const lines = readFileSync(info.path, "utf8").split("\n");
      const from = Math.max(1, Number(a.offset ?? 1)) - 1;
      return clip(lines.slice(from, a.limit ? from + Number(a.limit) : undefined).join("\n"), MAX_READ);
    },
  },
  {
    name: "fs_list",
    description: "List the entries of a directory.",
    schema: object({ path: { type: "string" } }),
    describe: (a, ctx) => readAction("fs.list", a, ctx),
    output: (a, ctx) => trustOf(ctx, a.path),
    async run(a, ctx) {
      const entries = readdirSync(look(ctx, a.path).path, { withFileTypes: true });
      return clip(entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort().join("\n") || "(empty)", MAX_READ);
    },
  },
  {
    name: "fs_search",
    description: "Search file contents with a JavaScript regular expression. Returns path:line: text.",
    schema: object({ pattern: { type: "string" }, path: { type: "string" } }, ["pattern"]),
    describe: (a, ctx) => readAction("fs.search", a, ctx),
    output: (a, ctx) => trustOf(ctx, a.path),
    async run(a, ctx) {
      const root = look(ctx, a.path).path;
      const re = new RegExp(String(a.pattern), "i");
      const hits: string[] = [];
      const files = statSync(root).isFile() ? [root] : walk(root);
      for (const file of files) {
        const info = look(ctx, file);
        if (info.secret || info.private || statSync(file).size > 1_000_000) continue;
        const text = readFileSync(file, "utf8");
        if (text.includes("\0")) continue;
        for (const [i, line] of text.split("\n").entries()) {
          if (re.test(line.slice(0, 2000))) hits.push(`${relative(root, file) || file}:${i + 1}: ${line.trim().slice(0, 200)}`);
          if (hits.length >= 200) return redact(hits.join("\n"));
        }
      }
      return redact(hits.join("\n")) || "no matches";
    },
  },
  {
    name: "fs_write",
    description: "Create or overwrite a file with the given content.",
    schema: object({ path: { type: "string" }, content: { type: "string" } }, ["path", "content"]),
    describe: (a, ctx) => writeAction("fs.write", a, ctx, `write ${String(a.content).length} chars to`),
    output: () => T.FIRST_PARTY,
    async run(a, ctx) {
      const info = look(ctx, a.path);
      mkdirSync(dirname(info.path), { recursive: true });
      writeFileSync(info.path, String(a.content));
      return `wrote ${info.path}`;
    },
  },
  {
    name: "fs_edit",
    description: "Replace one exact occurrence of old_text with new_text in a file.",
    schema: object({ path: { type: "string" }, old_text: { type: "string" }, new_text: { type: "string" } }, ["path", "old_text", "new_text"]),
    describe: (a, ctx) => writeAction("fs.edit", a, ctx, "edit"),
    output: () => T.FIRST_PARTY,
    async run(a, ctx) {
      const info = look(ctx, a.path);
      const text = readFileSync(info.path, "utf8");
      const old = String(a.old_text);
      const count = old ? text.split(old).length - 1 : 0;
      if (count !== 1) throw new Error(`old_text must occur exactly once; found ${count}`);
      writeFileSync(info.path, text.replace(old, () => String(a.new_text)));
      return `edited ${info.path}`;
    },
  },
];
