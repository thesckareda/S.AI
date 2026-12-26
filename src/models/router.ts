// Picks a model, falls back when a provider is down, and keeps the bill under the cap.
import type { Config, ModelSpec } from "../core/config.ts";
import type { SessionState } from "../core/policy.ts";
import { anthropicModel } from "./anthropic.ts";
import { fakeFromEnv } from "./fake.ts";
import { openaiModel } from "./openai.ts";
import { ModelError, type Model, type ModelReply, type Msg, type ProviderFactory, type ToolSpec } from "./types.ts";

export class Router {
  config: Config;
  providers = new Map<string, ProviderFactory>([
    ["openai", (id, spec) => openaiModel(id, spec)],
    ["anthropic", (id, spec) => anthropicModel(id, spec)],
    ["fake", fakeFromEnv],
  ]);
  private cache = new Map<string, Model>();

  constructor(config: Config) {
    this.config = config;
  }

  /** Tests and plugins can drop in a ready-made model. */
  set(model: Model): void {
    this.cache.set(model.id, model);
  }

  get(name: string): Model {
    const cached = this.cache.get(name);
    if (cached) return cached;
    const spec: ModelSpec | undefined = this.config.models[name];
    if (!spec) throw new ModelError(`no model named "${name}" (configured: ${Object.keys(this.config.models).join(", ")})`);
    const factory = this.providers.get(spec.provider);
    if (!factory) throw new ModelError(`no provider "${spec.provider}" for model "${name}"`);
    const model = factory(name, spec);
    this.cache.set(name, model);
    return model;
  }

  role(role: string): string {
    return this.config.roles[role] ?? this.config.model;
  }

  async complete(
    name: string,
    messages: Msg[],
    tools: ToolSpec[],
    state: SessionState,
    opts: { signal?: AbortSignal; maxCostUsd?: number; onFallback?: (from: string, to: string, why: string) => void } = {},
  ): Promise<ModelReply & { model: string }> {
    const cap = opts.maxCostUsd ?? this.config.budget.maxCostUsd;
    if (state.spentUsd >= cap) throw new ModelError(`cost limit $${cap} reached`);
    const chain = [name, ...this.config.fallback.filter((f) => f !== name)];
    let last: Error | undefined;
    for (const [i, id] of chain.entries()) {
      try {
        const model = this.get(id);
        const reply = await model.complete(messages, tools, opts.signal);
        const { inputPerM = 0, outputPerM = 0 } = model.spec;
        state.spentUsd += (reply.usage.input * inputPerM + reply.usage.output * outputPerM) / 1e6;
        return { ...reply, model: id };
      } catch (err) {
        last = err as Error;
        const retryable = err instanceof ModelError && err.retryable;
        const next = chain[i + 1];
        if (!retryable || !next || opts.signal?.aborted) break;
        opts.onFallback?.(id, next, last.message);
      }
    }
    throw last ?? new ModelError("no model available");
  }
}
