// Policy Decision Point (diagram 07). A pure function: same input, same verdict.
// Ordered; the first terminal verdict wins. The default is ASK, never ALLOW.
import { E, T, type Action, type Capability, type Decision, type Effect, type Provenance, type Verdict } from "./types.ts";
import { canonical, matches } from "./util.ts";

export interface Rule {
  /** Action name pattern. */
  action: string;
  /** Optional regex tested against the action's canonical args. */
  where?: string;
}

export interface GrantSpec {
  actions: Rule[];
  never?: Rule[];
  maxEffect: Effect;
  /** Show it and auto-commit after this many seconds unless vetoed. */
  stageSeconds?: number;
  maxUses?: number;
  note?: string;
}

export interface Grant {
  id: string;
  spec: GrantSpec;
  expires: number;
  uses: number;
}

export interface PolicyConfig {
  deny: Rule[];
  ask: Rule[];
  allow: Rule[];
  maxEffect: Effect;
  /** Effect classes at or below this are automatic inside the workspace. */
  autoEffect: Effect;
  /** Off by default: once true, sensitive-to-new-host is DENY instead of ASK. */
  strictRails: boolean;
}

export interface SessionState {
  actions: number;
  spentUsd: number;
  readPrivate: boolean;
  readSecret: boolean;
}

export interface PolicyInput {
  action: Action;
  capability: Capability;
  provenance: Provenance;
  config: PolicyConfig;
  state: SessionState;
  grants: Grant[];
  /** True when the user named the host themselves. */
  hostFromUser?: boolean;
  /** True when the host came from a file or other content that was read. */
  hostFromReading?: boolean;
}

export function ruleMatches(rule: Rule, action: Action): boolean {
  if (!matches(rule.action, action.name)) return false;
  if (!rule.where) return true;
  try {
    return new RegExp(rule.where, "i").test(canonical(action.args));
  } catch {
    return false;
  }
}

/** A bad regex in a deny rule must block, not silently vanish. */
function ruleMatchesStrict(rule: Rule, action: Action): boolean {
  if (!matches(rule.action, action.name)) return false;
  if (!rule.where) return true;
  try {
    return new RegExp(rule.where, "i").test(canonical(action.args));
  } catch {
    return true;
  }
}

const d = (verdict: Verdict, rule: string, reason: string, stepUp = false): Decision => ({ verdict, rule, reason, ...(stepUp ? { stepUp } : {}) });

export function decide(input: PolicyInput): Decision {
  const decision = evaluate(input);
  // Whichever rule asked, a destructive action needs the typed code.
  const asks = decision.verdict === "ask" || decision.verdict === "stage";
  return asks && input.action.effect === E.DESTRUCTIVE ? { ...decision, stepUp: true } : decision;
}

function evaluate(input: PolicyInput): Decision {
  const { action, capability, provenance, config, state, grants } = input;
  const flags = action.flags ?? {};

  // 1. Hard denials. No configuration can lift these.
  if (flags.selfModify) return d("deny", "hard:self-modify", "would change the guard's own settings or an agent's settings");
  const denied = config.deny.find((r) => ruleMatchesStrict(r, action));
  if (denied) return d("deny", "config:deny", `blocked by deny rule "${denied.action}"`);
  if (action.effect > config.maxEffect) return d("deny", "config:max-effect", `effect E${action.effect} is above the configured maximum E${config.maxEffect}`);

  // 2. Capability token.
  if (!capability.actions.some((p) => matches(p, action.name))) return d("deny", "capability:action", `${action.name} is outside this agent's capability`);
  if (action.effect > capability.maxEffect) return d("deny", "capability:effect", `effect E${action.effect} is above this agent's ceiling E${capability.maxEffect}`);

  // 3. Budgets.
  if (state.actions >= capability.maxActions) return d("deny", "budget:actions", `action limit ${capability.maxActions} reached`);
  if (state.spentUsd >= capability.maxCostUsd) return d("deny", "budget:cost", `cost limit $${capability.maxCostUsd} reached`);

  // 4. Deterministic rails.
  const rail = (name: string, reason: string): Decision => d(config.strictRails ? "deny" : "ask", `rail:${name}`, reason);
  if (flags.egress && state.readSecret) return rail("credential-to-network", "a credential file was read earlier and this can send data out");
  if (flags.egress && state.readPrivate && !input.hostFromUser && (provenance === T.UNTRUSTED || input.hostFromReading)) {
    return rail("private-data-to-new-host", "private data was read and the destination was picked up from something read, not from you");
  }
  if (flags.readsSecret) return d("ask", "rail:secret-read", "reads a credential file");
  const asked = config.ask.find((r) => ruleMatchesStrict(r, action));
  if (asked) return d("ask", "config:ask", `ask rule "${asked.action}"`);

  // 5. Untrusted ancestry. Stricter than the diagram: local writes count too,
  //    because a file written from untrusted text can run later.
  if (action.effect >= E.LOCAL_WRITE && provenance === T.UNTRUSTED) {
    return d("ask", "provenance:untrusted", "arguments derived from untrusted content", action.effect === E.DESTRUCTIVE);
  }

  // 6. Destructive or financial.
  if (action.effect === E.DESTRUCTIVE) return d("ask", "effect:destructive", "destructive or financial action", true);

  // 7. Grants and the user's own allow rules.
  for (const g of grants) {
    if (g.expires <= Date.now()) continue;
    if (g.spec.maxUses !== undefined && g.uses >= g.spec.maxUses) continue;
    if (action.effect > g.spec.maxEffect) continue;
    if (g.spec.never?.some((r) => ruleMatchesStrict(r, action))) continue;
    if (!g.spec.actions.some((r) => ruleMatches(r, action))) continue;
    if (g.spec.stageSeconds) return d("stage", `grant:${g.id}`, `granted; commits after ${g.spec.stageSeconds}s unless vetoed`);
    return d("allow", `grant:${g.id}`, "covered by a grant");
  }
  if (config.allow.some((r) => ruleMatches(r, action))) return d("allow", "config:allow", "allow rule");

  // 8. Cheap, reversible work inside the workspace.
  if (action.effect <= config.autoEffect && action.effect <= E.LOCAL_WRITE && !flags.outsideWorkspace) {
    return d("allow", "default:workspace", "inside the workspace and reversible");
  }

  // 11. Anything else.
  return d("ask", "default:ask", "no rule covers this");
}
