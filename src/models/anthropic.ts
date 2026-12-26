// Claude through the official SDK. Also works against Anthropic-compatible endpoints.
import Anthropic from "@anthropic-ai/sdk";
import type { ModelSpec } from "../core/config.ts";
import { ModelError, requireKey, type Model, type ModelReply, type Msg, type ToolSpec } from "./types.ts";

export function toAnthropic(messages: Msg[], id: string): { system: string; messages: any[] } {
  const system: string[] = [];
  const out: any[] = [];
  for (const m of messages) {
    if (m.role === "system") system.push(m.content);
    else if (m.role === "user") out.push({ role: "user", content: m.content });
    else if (m.role === "tool") {
      const block = { type: "tool_result", tool_use_id: m.callId, content: m.content, ...(m.isError ? { is_error: true } : {}) };
      // All results for one turn belong in a single user message.
      const last = out.at(-1);
      if (last?.role === "user" && Array.isArray(last.content) && last.content[0]?.type === "tool_result") last.content.push(block);
      else out.push({ role: "user", content: [block] });
    } else if (m.raw?.provider === id) {
      // Thinking blocks must come back byte for byte.
      out.push({ role: "assistant", content: m.raw.data });
    } else {
      const content: any[] = [];
      if (m.content) content.push({ type: "text", text: m.content });
      for (const c of m.toolCalls) content.push({ type: "tool_use", id: c.id, name: c.name, input: c.args });
      if (content.length) out.push({ role: "assistant", content });
    }
  }
  return { system: system.join("\n\n"), messages: out };
}

function clientOptions(spec: ModelSpec, firstParty: boolean) {
  const base = { maxRetries: 3, ...(spec.baseUrl ? { baseURL: spec.baseUrl } : {}) };
  // Another host only ever gets the key named for it, never whatever the SDK finds.
  if (!firstParty) return { ...base, apiKey: requireKey(spec) ?? "none", authToken: null };
  // With the standard variable, leave it to the SDK: a key, a token or `ant auth login`.
  if (!spec.apiKeyEnv || spec.apiKeyEnv === "ANTHROPIC_API_KEY") return base;
  return { ...base, apiKey: requireKey(spec) };
}

export function anthropicModel(id: string, spec: ModelSpec, client?: any): Model {
  const firstParty = !spec.baseUrl || new URL(spec.baseUrl).hostname === "api.anthropic.com";
  return {
    id,
    spec,
    async complete(messages, tools: ToolSpec[], signal): Promise<ModelReply> {
      const api: any = client ?? new Anthropic(clientOptions(spec, firstParty));
      const converted = toAnthropic(messages, id);
      const params: any = {
        model: spec.model,
        max_tokens: spec.maxTokens ?? 16000,
        ...(converted.system ? { system: converted.system } : {}),
        messages: converted.messages,
        ...(tools.length ? { tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema })) } : {}),
        ...(firstParty
          ? {
              thinking: { type: "adaptive" },
              ...(spec.effort ? { output_config: { effort: spec.effort } } : {}),
              cache_control: { type: "ephemeral" },
              // If a safety classifier declines, let the API pick a fallback model.
              betas: ["server-side-fallback-2026-07-01"],
              fallbacks: "default",
            }
          : {}),
      };
      const messagesApi = firstParty ? api.beta.messages : api.messages;
      let response: any;
      try {
        response = await messagesApi.stream(params, { signal }).finalMessage();
      } catch (err: any) {
        const status = err?.status;
        const hint = firstParty && /authentication|apiKey/i.test(err.message) ? " (run `ant auth login`, or set ANTHROPIC_API_KEY)" : "";
        throw new ModelError(`${id}: ${err.message}${hint}`, status === undefined || status === 429 || status >= 500);
      }
      const blocks: any[] = response.content ?? [];
      const toolCalls = blocks
        .filter((b) => b.type === "tool_use")
        .map((b) => ({ id: b.id, name: b.name, args: (b.input ?? {}) as Record<string, unknown> }));
      const stopReason = response.stop_reason;
      const usage = response.usage ?? {};
      return {
        text: blocks.filter((b) => b.type === "text").map((b) => b.text).join(""),
        toolCalls,
        stop:
          stopReason === "tool_use" ? "tools"
          : stopReason === "end_turn" || stopReason === "stop_sequence" ? "end"
          : stopReason === "max_tokens" ? "length"
          : stopReason === "refusal" ? "refusal"
          : "other",
        usage: {
          input: (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
          output: usage.output_tokens ?? 0,
        },
        raw: { provider: id, data: blocks },
      };
    },
  };
}
