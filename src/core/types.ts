// Shared vocabulary. Diagram 05 of docs/sai-architecture.puml.

/** Effect class: how much damage an action can do. Higher is worse. */
export const E = {
  COMPUTE: 0,
  PUBLIC_READ: 1,
  PRIVATE_READ: 2,
  LOCAL_WRITE: 3,
  EXTERNAL_COMPENSABLE: 4,
  EXTERNAL_IRREVERSIBLE: 5,
  DESTRUCTIVE: 6,
} as const;
export type Effect = (typeof E)[keyof typeof E];

/** Where a piece of information came from. T3 is data, never an instruction. */
export const T = { USER: 0, FIRST_PARTY: 1, THIRD_PARTY: 2, UNTRUSTED: 3 } as const;
export type Provenance = (typeof T)[keyof typeof T];

export type Verdict = "allow" | "deny" | "ask" | "stage";

export interface Action {
  /** Namespaced name, e.g. "fs.write", "shell.run", "mcp.github.create_issue". */
  name: string;
  effect: Effect;
  args: Record<string, unknown>;
  /** One line a human can read. Built by code from args, never by the model. */
  summary: string;
  /** Facts about the target that the tool established from the real args. */
  flags?: ActionFlags;
}

export interface ActionFlags {
  /** Touches S.AI's own state or an agent's settings. Always denied. */
  selfModify?: boolean;
  /** Path resolves outside every workspace and read root. */
  outsideWorkspace?: boolean;
  /** Reads a credential-like file. */
  readsSecret?: boolean;
  /** Can send data off this machine. */
  egress?: boolean;
  /** Host the action talks to, if any. */
  host?: string;
}

export interface Decision {
  verdict: Verdict;
  rule: string;
  reason: string;
  /** Destructive actions need the user to retype a code, not just press y. */
  stepUp?: boolean;
}

export interface Capability {
  /** Action name patterns: "fs.*", "shell.run", "*". */
  actions: string[];
  maxEffect: Effect;
  maxCostUsd: number;
  maxActions: number;
}

export interface ApprovalRequest {
  id: string;
  action: Action;
  decision: Decision;
  payloadHash: string;
  expiresAt: number;
  /** Which agent or model is asking. */
  actor: string;
}

export interface ApprovalAnswer {
  approve: boolean;
  payloadHash: string;
  correction?: string;
  by: string;
}

export interface Approver {
  ask(req: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalAnswer>;
}
