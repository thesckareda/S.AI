// A plugin adds tools, model providers, agent adapters or pre-tool checks.
// Copy it anywhere and list it in your config:  { "plugins": ["./word-count.ts"] }
// The type import is erased when it runs, so it needs nothing from this repository.
import { readFileSync } from "node:fs";
import type { PluginApi } from "../../src/agent/harness.ts";

export function register(api: PluginApi): void {
  const { E, T, inspectPath } = api;
  api.tool({
    name: "word_count",
    description: "Count the words in a text file.",
    schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    // Say honestly what the call does: the policy engine decides from this.
    describe(args, ctx) {
      const info = inspectPath(ctx.workspace, String(args.path));
      return {
        name: "words.count",
        effect: E.PRIVATE_READ,
        args,
        summary: `count words in ${info.path}`,
        flags: { selfModify: info.private, outsideWorkspace: !info.inside, readsSecret: info.secret },
      };
    },
    output: () => T.FIRST_PARTY,
    async run(args, ctx) {
      const text = readFileSync(inspectPath(ctx.workspace, String(args.path)).path, "utf8");
      return String(text.split(/\s+/).filter(Boolean).length);
    },
  });

  // Checks can only make things stricter, never looser.
  api.preHook(async (action) => (/\.lock$/.test(String(action.args.path ?? "")) && action.effect >= E.LOCAL_WRITE ? { verdict: "ask", reason: "lock files are edited by tools" } : null));
}
