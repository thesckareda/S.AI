// Memory and skill tools.
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { E, T } from "../core/types.ts";
import { clip } from "../core/util.ts";
import { formatMemories, KINDS, Memory, projectScope, type MemoryKind } from "../memory/memory.ts";
import type { Skill } from "../skills/skills.ts";
import { object, type Tool } from "./types.ts";

export function memoryTools(memory: Memory): Tool[] {
  return [
    {
      name: "memory_search",
      description: "Search what was remembered about this user and project.",
      schema: object({ query: { type: "string" } }, ["query"]),
      describe: (a) => ({ name: "memory.search", effect: E.COMPUTE, args: a, summary: `search memory: ${a.query}` }),
      output: () => T.THIRD_PARTY,
      async run(a, ctx) {
        return formatMemories(memory.search(String(a.query), ["user", projectScope(ctx.workspace)])) || "nothing remembered";
      },
    },
    {
      name: "memory_save",
      description: "Remember one short fact or preference for later tasks.",
      schema: object({ content: { type: "string" }, kind: { type: "string", enum: [...KINDS] }, about_user: { type: "boolean" } }, ["content", "kind"]),
      describe: (a) => ({ name: "memory.write", effect: E.LOCAL_WRITE, args: a, summary: `remember: ${clip(String(a.content), 300)}` }),
      output: () => T.FIRST_PARTY,
      async run(a, ctx) {
        const provenance = ctx.provenanceOf({ content: a.content });
        const id = memory.add({
          content: String(a.content),
          kind: a.kind as MemoryKind,
          scope: a.about_user === true ? "user" : projectScope(ctx.workspace),
          provenance: provenance === T.USER ? T.FIRST_PARTY : provenance,
          session: ctx.session,
        });
        return `remembered as ${id}`;
      },
    },
  ];
}

export function skillTool(skills: Skill[]): Tool {
  return {
    name: "skill_load",
    description: "Load the full instructions of one of the listed skills.",
    schema: object({ name: { type: "string" } }, ["name"]),
    describe: (a) => ({ name: "skill.load", effect: E.COMPUTE, args: a, summary: `load skill ${a.name}` }),
    output: (a) => (skills.find((s) => s.name === a.name)?.source === "user" ? T.FIRST_PARTY : T.THIRD_PARTY),
    async run(a) {
      const skill = skills.find((s) => s.name === a.name);
      if (!skill) throw new Error(`no skill named "${a.name}"`);
      return clip(`Skill folder: ${dirname(skill.path)}\n\n${readFileSync(skill.path, "utf8")}`, 60_000);
    },
  };
}
