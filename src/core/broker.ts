// The Effect Broker: the only way an action is released (diagrams 04 and 08).
// describe -> provenance -> policy -> approval bound to a payload hash -> re-check -> commit.
import type { EventLog } from "./db.ts";
import type { Grants } from "./grants.ts";
import { decide, type PolicyConfig, type SessionState } from "./policy.ts";
import { Taint } from "./taint.ts";
import { E, type Action, type Approver, type Capability, type Decision, type Provenance } from "./types.ts";
import { canonical, newId, sha256 } from "./util.ts";

export type Status = "committed" | "released" | "denied" | "rejected" | "failed" | "duplicate";

export interface Outcome<R = unknown> {
  status: Status;
  reason: string;
  rule: string;
  result?: R;
  correction?: string;
}

/** User-defined pre-tool hooks. They can only make things stricter. */
export type PreHook = (action: Action) => Promise<{ verdict: "deny" | "ask"; reason: string } | null>;

export interface BrokerOptions {
  log: EventLog;
  grants: Grants;
  policy: PolicyConfig;
  approver: Approver;
  capability: Capability;
  session: string;
  actor: string;
  taint?: Taint;
  state?: SessionState;
  preHooks?: PreHook[];
  approvalTtlMs?: number;
  /** Set for another agent: what it reads can't be seen, so any new host is suspect. */
  blind?: boolean;
}

export const freshState = (): SessionState => ({ actions: 0, spentUsd: 0, readPrivate: false, readSecret: false });

export const payloadHash = (a: Action): string => sha256(canonical({ name: a.name, effect: a.effect, args: a.args, flags: a.flags ?? {} }));

export class Broker {
  o: BrokerOptions;
  taint: Taint;
  state: SessionState;

  constructor(options: BrokerOptions) {
    this.o = options;
    this.taint = options.taint ?? new Taint();
    this.state = options.state ?? freshState();
  }

  /** A child shares taint and spend with its parent but can only hold less authority. */
  child(actor: string, capability: Capability, approver: Approver = this.o.approver): Broker {
    return new Broker({ ...this.o, actor, capability, approver, taint: this.taint, state: this.state });
  }

  private decideFor(action: Action, provenance: Provenance): Decision {
    return decide({
      action,
      capability: this.o.capability,
      provenance,
      config: this.o.policy,
      state: this.state,
      grants: this.o.grants.active(),
      hostFromUser: action.flags?.host ? this.taint.userMentioned(action.flags.host) : false,
      hostFromReading: action.flags?.host ? this.o.blind === true || this.taint.hostFromReading(action.flags.host) : false,
    });
  }

  private emit(type: string, data: Record<string, unknown>): void {
    this.o.log.append(this.o.session, type, { actor: this.o.actor, ...data });
  }

  private ledger(id: string, status: string, detail?: string): void {
    this.o.log.db.prepare("UPDATE effects SET status=?, detail=? WHERE id=?").run(status, detail ?? null, id);
  }

  /** Release an action that another agent will execute itself. */
  async authorize(describe: () => Action, idem: string, signal?: AbortSignal): Promise<Outcome> {
    return this.pipeline(describe, idem, undefined, signal);
  }

  /** Authorize and execute. `exec` receives exactly the arguments that were approved. */
  async run<R>(describe: () => Action, idem: string, exec: (args: Record<string, unknown>) => Promise<R>, signal?: AbortSignal): Promise<Outcome<R>> {
    return this.pipeline(describe, idem, exec, signal) as Promise<Outcome<R>>;
  }

  private async pipeline(
    describe: () => Action,
    idem: string,
    exec: ((args: Record<string, unknown>) => Promise<unknown>) | undefined,
    signal?: AbortSignal,
  ): Promise<Outcome> {
    const action = structuredClone(describe());
    const hash = payloadHash(action);
    const key = `${this.o.session}:${idem}`;
    const effectId = newId("eff");
    const inserted = this.o.log.db
      .prepare("INSERT OR IGNORE INTO effects(id,idem,session,action,effect,payload_hash,status,created) VALUES(?,?,?,?,?,?,?,?)")
      .run(effectId, key, this.o.session, action.name, action.effect, hash, "pending", new Date().toISOString());
    if (Number(inserted.changes) === 0) {
      this.emit("effect.duplicate", { action: action.name, idem });
      return { status: "duplicate", rule: "idempotency", reason: "this call id was already handled" };
    }

    const provenance = this.taint.provenanceOf(action.args);
    let decision = this.decideFor(action, provenance);
    if (decision.verdict !== "deny") {
      for (const hook of this.o.preHooks ?? []) {
        const h = await hook(action).catch((err: Error) => ({ verdict: "deny" as const, reason: `hook failed: ${err.message}` }));
        if (!h) continue;
        if (h.verdict === "deny") {
          decision = { verdict: "deny", rule: "hook", reason: h.reason };
          break;
        }
        if (decision.verdict !== "ask") decision = { verdict: "ask", rule: "hook", reason: h.reason };
      }
    }
    this.emit("policy.decision", { effectId, action: action.name, effect: action.effect, summary: action.summary, provenance, ...decision, payloadHash: hash });

    const stop = (status: "denied" | "rejected" | "failed", reason: string, rule: string, correction?: string): Outcome => {
      this.ledger(effectId, status, reason);
      this.emit(`effect.${status}`, { effectId, action: action.name, reason, rule, correction });
      return { status, reason, rule, ...(correction ? { correction } : {}) };
    };

    if (decision.verdict === "deny") return stop("denied", decision.reason, decision.rule);

    if (decision.verdict === "ask" || decision.verdict === "stage") {
      const req = {
        id: effectId,
        action,
        decision,
        payloadHash: hash,
        actor: this.o.actor,
        expiresAt: Date.now() + (this.o.approvalTtlMs ?? 15 * 60_000),
      };
      this.ledger(effectId, "staged");
      this.emit("effect.staged", { effectId, action: action.name, summary: action.summary, reason: decision.reason, stepUp: decision.stepUp });
      let answer;
      try {
        answer = await this.o.approver.ask(req, signal);
      } catch (err) {
        return stop("rejected", `approval failed: ${(err as Error).message}`, "approval:error");
      }
      if (!answer.approve) return stop("rejected", answer.correction || "rejected by user", "approval:rejected", answer.by === "system" ? undefined : answer.correction);
      if (answer.payloadHash !== hash) return stop("rejected", "approval does not match this payload", "approval:hash");
      if (Date.now() > req.expiresAt) return stop("rejected", "approval expired", "approval:expired");
      this.emit("approval.granted", { effectId, by: answer.by });
    }

    // Re-check: the target may have moved (symlink swap) or policy may have changed.
    const now = describe();
    if (payloadHash(now) !== hash) return stop("denied", "the target changed after it was checked", "recheck:changed");
    const again = this.decideFor(action, provenance);
    if (again.verdict === "deny") return stop("denied", again.reason, again.rule);
    if (decision.rule.startsWith("grant:")) this.o.grants.used(decision.rule.slice("grant:".length));

    this.state.actions++;
    if (action.effect === E.PRIVATE_READ) this.state.readPrivate = true;
    if (action.flags?.readsSecret) this.state.readSecret = true;

    if (!exec) {
      this.ledger(effectId, "released");
      this.emit("effect.released", { effectId, action: action.name });
      return { status: "released", reason: decision.reason, rule: decision.rule };
    }
    try {
      const result = await exec(structuredClone(action.args));
      this.ledger(effectId, "committed");
      this.emit("effect.committed", { effectId, action: action.name });
      return { status: "committed", reason: decision.reason, rule: decision.rule, result };
    } catch (err) {
      return stop("failed", (err as Error).message, "exec:error");
    }
  }
}
