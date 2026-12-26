import type { Broker } from "../core/broker.ts";
import type { AgentSpec, Config } from "../core/config.ts";
import { E, type Effect } from "../core/types.ts";
import type { Gate } from "./gate.ts";

/**
 * enforced    every tool call passes S.AI's gate, and a broken gate blocks
 * cooperative the agent asks when it decides to; S.AI can't stop what it doesn't ask about
 * observe     S.AI only watches; the agent is started read-only
 */
export type Level = "enforced" | "cooperative" | "observe";

export const CEILING: Record<Level, Effect> = { enforced: E.DESTRUCTIVE, cooperative: E.LOCAL_WRITE, observe: E.PRIVATE_READ };

export interface Detected {
  installed: boolean;
  command: string;
  version?: string;
}

export interface AdapterRun {
  task: string;
  /** The project's AGENTS.md and similar, for agents that aren't allowed to load them. */
  notes?: string;
  workspace: string;
  config: Config;
  spec: AgentSpec;
  broker: Broker;
  gate: Gate;
  signal?: AbortSignal;
  onText?: (text: string) => void;
}

export interface AdapterResult {
  ok: boolean;
  text: string;
  reason: string;
  /** Tool calls that ran without passing the gate. Should always be empty. */
  ungated: string[];
}

export interface Adapter {
  id: string;
  title: string;
  command: string;
  level(spec: AgentSpec): { level: Level; why: string };
  run(r: AdapterRun): Promise<AdapterResult>;
}
