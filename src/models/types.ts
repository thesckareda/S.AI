import type { ModelSpec } from "../core/config.ts";

export interface ToolSpec {
  name: string;
  description: string;
  schema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** Set when the model sent arguments that aren't valid JSON. */
  argsError?: string;
}

export type Msg =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  // `raw` is replayed untouched to the same provider: thinking blocks and
  // reasoning_content are only accepted exactly as they were sent.
  | { role: "assistant"; content: string; toolCalls: ToolCall[]; raw?: { provider: string; data: unknown } }
  | { role: "tool"; callId: string; name: string; content: string; isError?: boolean };

export interface ModelReply {
  text: string;
  toolCalls: ToolCall[];
  stop: "end" | "tools" | "length" | "refusal" | "other";
  usage: { input: number; output: number };
  raw?: { provider: string; data: unknown };
}

export interface Model {
  id: string;
  spec: ModelSpec;
  complete(messages: Msg[], tools: ToolSpec[], signal?: AbortSignal): Promise<ModelReply>;
}

export type ProviderFactory = (id: string, spec: ModelSpec) => Model;

export class ModelError extends Error {
  retryable: boolean;
  constructor(message: string, retryable = false) {
    super(message);
    this.retryable = retryable;
  }
}

export function requireKey(spec: ModelSpec): string | undefined {
  if (!spec.apiKeyEnv) return undefined;
  const key = process.env[spec.apiKeyEnv];
  if (!key) throw new ModelError(`set ${spec.apiKeyEnv} to use this model`, true);
  return key;
}
