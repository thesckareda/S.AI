// SKILL.md folders, read from the places the other agents already use, so a skill
// written for Claude Code, Hermes, OpenCode or OpenClaw works here unchanged.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { saiHome } from "../core/util.ts";

export interface Skill {
  name: string;
  description: string;
  path: string;
  source: "project" | "user";
}

export function frontmatter(text: string): Record<string, string> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text.replace(/^\uFEFF/, ""));
  const out: Record<string, string> = {};
  if (!m) return out;
  const lines = m[1]!.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(lines[i]!);
    if (!kv) continue;
    let value = kv[2]!.trim();
    if (value === "" || /^[>|][+-]?$/.test(value)) {
      const block: string[] = [];
      while (lines[i + 1] !== undefined && /^\s+\S/.test(lines[i + 1]!)) block.push(lines[++i]!.trim());
      value = block.join(" ");
    }
    out[kv[1]!] = value.replace(/^["'](.*)["']$/, "$1");
  }
  return out;
}

export function skillRoots(workspace: string, extra: string[] = []): { dir: string; source: Skill["source"] }[] {
  const home = homedir();
  const project = [".sai/skills", ".agents/skills", ".claude/skills", ".opencode/skills"].map((d) => ({ dir: join(workspace, d), source: "project" as const }));
  const user = [
    join(saiHome(), "skills"),
    join(home, ".agents", "skills"),
    join(home, ".claude", "skills"),
    join(process.env.HERMES_HOME || (process.platform === "win32" ? join(process.env.LOCALAPPDATA ?? home, "hermes") : join(home, ".hermes")), "skills"),
    join(home, ".openclaw", "skills"),
    join(home, ".config", "opencode", "skills"),
    ...extra.map((d) => resolve(workspace, d)),
  ].map((dir) => ({ dir, source: "user" as const }));
  // The user's own skills win, so a repository can't quietly replace one by name.
  return [...user, ...project];
}

export function loadSkills(workspace: string, extra: string[] = []): Skill[] {
  const found = new Map<string, Skill>();
  for (const { dir, source } of skillRoots(workspace, extra)) {
    const scan = (current: string, depth: number) => {
      if (depth > 3 || !existsSync(current)) return;
      let entries;
      try {
        entries = readdirSync(current, { withFileTypes: true });
      } catch {
        return;
      }
      const file = entries.find((e) => e.isFile() && e.name.toLowerCase() === "skill.md");
      if (file) {
        const path = join(current, file.name);
        const meta = frontmatter(readFileSync(path, "utf8"));
        const name = meta.name || current.split(/[\\/]/).at(-1)!;
        if (!found.has(name)) found.set(name, { name, description: (meta.description ?? "").slice(0, 400), path, source });
        return;
      }
      for (const e of entries) if ((e.isDirectory() || e.isSymbolicLink()) && e.name !== "node_modules") scan(join(current, e.name), depth + 1);
    };
    scan(dir, 0);
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}
