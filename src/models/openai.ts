// Any OpenAI-compatible endpoint: DeepSeek, OpenRouter, Ollama, vLLM, Nous and others.
import type { ModelSpec } from "../core/config.ts";
import { ModelError, requireKey, type Model, type ModelReply, type Msg, type ToolSpec } from "./types.ts";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function toOpenAI(messages: Msg[], id: string, spec: ModelSpec): any[] {
  return messages.map((m) => {
    if (m.role === "tool") return { role: "tool", tool_call_id: m.callId, content: m.content };
    if (m.role !== "assistant") return { role: m.role, content: m.content };
    if (m.raw?.provider === id) {
      const { reasoning_content, ...rest } = m.raw.data as Record<string, unknown>;
      return spec.replayReasoning && reasoning_content !== undefined ? { ...rest, reasoning_content } : rest;
    }
    return {
      role: "assistant",
      content: m.content || null,
      ...(spec.replayReasoning ? { reasoning_content: "" } : {}),
      ...(m.toolCalls.length
        ? { tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })) }
        : {}),
    };
  });
}

export function openaiModel(id: string, spec: ModelSpec, fetchImpl: typeof fetch = fetch): Model {
  return {
    id,
    spec,
    async complete(messages, tools: ToolSpec[], signal): Promise<ModelReply> {
      const key = requireKey(spec);
      const body = {
        model: spec.model,
        messages: toOpenAI(messages, id, spec),
        ...(spec.maxTokens ? { max_tokens: spec.maxTokens } : {}),
        ...(spec.effort ? { reasoning_effort: spec.effort } : {}),
        ...(tools.length
          ? { tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.schema } })) }
          : {}),
      };
      let response: Response | undefined;
      for (let attempt = 0; ; attempt++) {
        const timeout = AbortSignal.timeout(600_000);
        response = await fetchImpl(`${(spec.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "")}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
          body: JSON.stringify(body),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          // A redirect could carry the API key to another host.
          redirect: "error",
        }).catch((err: Error) => {
          throw new ModelError(`${id}: ${err.message}`, !signal?.aborted);
        });
        const retryable = response.status === 429 || response.status >= 500;
        if (response.ok || !retryable || attempt >= 2) break;
        await sleep(Math.min(Number(response.headers.get("retry-after")) * 1000 || 500 * 2 ** attempt, 20_000));
      }
      if (!response.ok) {
        const text = (await response.text()).slice(0, 500);
        throw new ModelError(`${id}: HTTP ${response.status} ${text}`, response.status === 429 || response.status >= 500);
      }
      const json: any = await response.json();
      const choice = json.choices?.[0];
      if (!choice) throw new ModelError(`${id}: response had no choices`, true);
      const msg = choice.message ?? {};
      const toolCalls = (msg.tool_calls ?? []).map((c: any, i: number) => {
        const call = { id: c.id || `call_${Date.now()}_${i}`, name: c.function?.name ?? "", args: {} as Record<string, unknown> };
        try {
          const parsed = JSON.parse(c.function?.arguments || "{}");
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
          return { ...call, args: parsed };
        } catch (err) {
          return { ...call, argsError: (err as Error).message };
        }
      });
      const finish = choice.finish_reason;
      return {
        text: typeof msg.content === "string" ? msg.content : "",
        toolCalls,
        stop: finish === "length" ? "length" : finish === "content_filter" ? "refusal" : toolCalls.length ? "tools" : "end",
        usage: { input: json.usage?.prompt_tokens ?? 0, output: json.usage?.completion_tokens ?? 0 },
        raw: { provider: id, data: msg },
      };
    },
  };
}
