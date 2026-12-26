import type { Config } from "../core/config.ts";
import type { Action, Provenance } from "../core/types.ts";
import type { ToolSpec } from "../models/types.ts";
import type { Field } from "../agent/quarantine.ts";

export interface ToolContext {
  workspace: string;
  config: Config;
  session: string;
  signal?: AbortSignal;
  provenanceOf(args: Record<string, unknown>): Provenance;
  /** Reads untrusted text with a tool-less model and returns only typed values. */
  extract?(text: string, fields: Record<string, Field>): Promise<Record<string, unknown>>;
}

export interface Tool extends ToolSpec {
  /** States what these exact args would do. Runs before and again after approval. */
  describe(args: Record<string, unknown>, ctx: ToolContext): Action;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
  /** How far to trust what comes back. */
  output(args: Record<string, unknown>, ctx: ToolContext): Provenance;
}

/** Enough JSON Schema for tool inputs: required, primitive types, no extra keys. */
export function validateArgs(schema: Record<string, any>, args: Record<string, unknown>): string | null {
  const props: Record<string, any> = schema.properties ?? {};
  for (const key of schema.required ?? []) if (args[key] === undefined) return `missing "${key}"`;
  for (const [key, value] of Object.entries(args)) {
    const p = props[key];
    if (!p) {
      if (schema.additionalProperties === false) return `unexpected "${key}"`;
      continue;
    }
    const type = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
    const want: string | undefined = p.type;
    if (!want) continue;
    if (want === "integer" ? !Number.isInteger(value) : want !== type) return `"${key}" must be ${want}`;
    if (p.enum && !p.enum.includes(value)) return `"${key}" must be one of ${p.enum.join(", ")}`;
  }
  return null;
}

export const object = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
