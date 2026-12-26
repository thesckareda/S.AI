// Standing permissions. Only the CLI creates them, and only from a real terminal.
import type { Db } from "./db.ts";
import type { Grant, GrantSpec } from "./policy.ts";
import { newId } from "./util.ts";

export class Grants {
  db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  add(spec: GrantSpec, days: number): Grant {
    if (!Number.isFinite(days) || days <= 0 || days > 365) throw new Error("a grant must expire within 1-365 days");
    if (!spec.actions.length) throw new Error("a grant needs at least one action");
    if (spec.actions.some((r) => r.action === "*" && !r.where)) throw new Error("a grant for every action is not allowed");
    if (spec.maxEffect >= 6) throw new Error("destructive actions can never be granted");
    for (const rule of [...spec.actions, ...(spec.never ?? [])]) if (rule.where) new RegExp(rule.where, "i");
    const id = newId("grant");
    const expires = Date.now() + days * 86_400_000;
    this.db.prepare("INSERT INTO grants(id,spec,created,expires) VALUES(?,?,?,?)").run(id, JSON.stringify(spec), new Date().toISOString(), expires);
    return { id, spec, expires, uses: 0 };
  }

  active(): Grant[] {
    const rows = this.db.prepare("SELECT id,spec,expires,uses FROM grants WHERE revoked IS NULL AND expires > ?").all(Date.now()) as any[];
    return rows.map((r) => ({ id: r.id, spec: JSON.parse(r.spec), expires: r.expires, uses: r.uses }));
  }

  revoke(id: string): boolean {
    return Number(this.db.prepare("UPDATE grants SET revoked=? WHERE id=? AND revoked IS NULL").run(new Date().toISOString(), id).changes) > 0;
  }

  used(id: string): void {
    this.db.prepare("UPDATE grants SET uses = uses + 1 WHERE id=?").run(id);
  }
}
