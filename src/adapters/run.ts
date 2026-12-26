// Runs one task on another agent, inside the limits its level allows.
import type { Harness } from "../agent/harness.ts";
import type { Handoff } from "../agent/loop.ts";
import type { SessionState } from "../core/policy.ts";
import { attenuate } from "../core/capability.ts";
import type { AgentSpec } from "../core/config.ts";
import { E, T, type Capability } from "../core/types.ts";
import { newId } from "../core/util.ts";
import { BUILTIN_ADAPTERS, genericAcp } from "./agents.ts";
import { startGate } from "./gate.ts";
import { CEILING, type Adapter, type AdapterResult, type Level } from "./types.ts";

export function resolveAdapter(harness: Harness, name: string): { adapter: Adapter; spec: AgentSpec } {
  const spec = harness.config.agents[name] ?? {};
  const kind = spec.kind ?? name;
  const adapter =
    harness.adapters.get(kind) ?? BUILTIN_ADAPTERS.find((a) => a.id === kind) ?? (kind === "acp" && spec.command ? genericAcp(name) : undefined);
  if (!adapter) throw new Error(`no agent named "${name}" (built in: ${BUILTIN_ADAPTERS.map((a) => a.id).join(", ")})`);
  return { adapter, spec };
}

export type Read = Pick<SessionState, "readPrivate" | "readSecret">;

export interface AgentRunOptions {
  signal?: AbortSignal;
  onText?: (text: string) => void;
  capability?: Capability;
  /** Lift the ceiling of a cooperative agent to that of an enforced one. */
  trustAgent?: boolean;
  /** Set when `task` was built by code: what the user really typed, and the rest. */
  handoff?: Handoff;
  /** What earlier members of the team had already read. */
  read?: Read;
}

export async function runExternalAgent(
  harness: Harness,
  name: string,
  task: string,
  opts: AgentRunOptions = {},
): Promise<AdapterResult & { session: string; level: Level; read?: Read }> {
  const { adapter, spec } = resolveAdapter(harness, name);
  const { level, why } = adapter.level(spec);
  const ceiling = level === "cooperative" && opts.trustAgent ? E.DESTRUCTIVE : CEILING[level];
  const capability = attenuate(opts.capability ?? harness.capability(), { maxEffect: ceiling });
  const session = newId("ses");
  const broker = harness.broker(name, { session, capability, blind: true });
  broker.taint.addUser(opts.handoff?.userTask ?? task);
  for (const text of opts.handoff?.data ?? []) broker.taint.addUntrusted(text);
  broker.state.readPrivate ||= opts.read?.readPrivate === true;
  broker.state.readSecret ||= opts.read?.readSecret === true;
  harness.log.append(session, "agent.started", { actor: name, task, level, why, ceiling: capability.maxEffect });
  // Read-only agents can't honour a ceiling below "read", so don't start one.
  if (capability.maxEffect < E.PRIVATE_READ && level !== "enforced") {
    return { ok: false, text: "", reason: `a ${level} agent can't be limited to E${capability.maxEffect}`, ungated: [], session, level };
  }
  const gate = await startGate({ agent: name, broker, workspace: harness.workspace, readRoots: harness.config.readRoots, signal: opts.signal });
  try {
    const result = await adapter.run({
      task,
      notes: harness.projectNotes(),
      workspace: harness.workspace,
      config: harness.config,
      spec,
      broker,
      gate,
      signal: opts.signal,
      onText: opts.onText,
    });
    // Another agent's answer is someone else's text.
    broker.taint.addUntrusted(result.text);
    harness.log.append(session, result.ok ? "agent.completed" : "agent.stopped", {
      actor: name,
      reason: result.reason,
      gated: gate.count,
      ungated: result.ungated,
      provenance: T.THIRD_PARTY,
    });
    return { ...result, session, level, read: { readPrivate: broker.state.readPrivate, readSecret: broker.state.readSecret } };
  } finally {
    await gate.close();
  }
}
