// Scripted model for tests and dry runs. No network, no cost.
import { readFileSync } from "node:fs";
import type { ModelSpec } from "../core/config.ts";
import { ModelError, type Model, type ModelReply, type Msg, type ToolSpec } from "./types.ts";

export interface Step {
  text?: string;
  calls?: { name: string; args?: Record<string, unknown> }[];
  stop?: ModelReply["stop"];
}

export type Script = Step[] | ((messages: Msg[], tools: ToolSpec[]) => Step);

export function fakeModel(id: string, script: Script, spec: ModelSpec = { provider: "fake", model: "fake" }): Model & { seen: Msg[][] } {
  let turn = 0;
  const seen: Msg[][] = [];
  return {
    id,
    spec,
    seen,
    async complete(messages, tools): Promise<ModelReply> {
      seen.push(structuredClone(messages));
      const step = typeof script === "function" ? script(messages, tools) : script[turn];
      turn++;
      if (!step) throw new ModelError(`${id}: script ran out after ${turn - 1} turns`);
      const toolCalls = (step.calls ?? []).map((c, i) => ({ id: `call_${turn}_${i}`, name: c.name, args: c.args ?? {} }));
      return {
        text: step.text ?? "",
        toolCalls,
        stop: step.stop ?? (toolCalls.length ? "tools" : "end"),
        usage: { input: 10, output: 10 },
      };
    },
  };
}

/** `provider: "fake"` in config reads its script from SAI_FAKE_SCRIPT. */
export function fakeFromEnv(id: string, spec: ModelSpec): Model {
  const file = process.env.SAI_FAKE_SCRIPT;
  if (!file) throw new ModelError("set SAI_FAKE_SCRIPT to a JSON array of steps");
  return fakeModel(id, JSON.parse(readFileSync(file, "utf8")) as Step[], spec);
}
