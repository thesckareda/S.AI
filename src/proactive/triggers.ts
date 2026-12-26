// Proactive, but only ever by proposing (diagram 10). Nothing here runs a task.
import { watch } from "node:fs";
import { resolve } from "node:path";
import type { TriggerSpec } from "../core/config.ts";
import type { Db } from "../core/db.ts";
import { newId } from "../core/util.ts";

export interface Proposal {
  id: string;
  trigger: string;
  text: string;
  task: string;
  status: "proposed" | "accepted" | "dismissed";
  created: string;
}

export class Proposals {
  db: Db;
  perDay: number;
  constructor(db: Db, perDay: number) {
    this.db = db;
    this.perDay = perDay;
  }

  list(status: Proposal["status"] = "proposed"): Proposal[] {
    return this.db.prepare("SELECT * FROM proposals WHERE status=? ORDER BY created").all(status) as unknown as Proposal[];
  }

  /** Respects the daily attention budget and what the user keeps dismissing. */
  offer(t: TriggerSpec, now = new Date()): Proposal | null {
    const count = (sql: string, ...args: string[]) => (this.db.prepare(sql).get(...args) as { n: number }).n;
    if (count("SELECT count(*) n FROM proposals WHERE created >= ?", `${now.toISOString().slice(0, 10)}T00:00:00`) >= this.perDay) return null;
    if (count("SELECT count(*) n FROM proposals WHERE trigger=? AND status='proposed'", t.name)) return null;
    const recent = this.db.prepare("SELECT status FROM proposals WHERE trigger=? AND status!='proposed' ORDER BY created DESC LIMIT 2").all(t.name) as { status: string }[];
    if (recent.length === 2 && recent.every((r) => r.status === "dismissed")) return null;
    const p: Proposal = { id: newId("prop"), trigger: t.name, text: t.suggest, task: t.task, status: "proposed", created: now.toISOString() };
    this.db.prepare("INSERT INTO proposals(id,trigger,text,task,status,created) VALUES(?,?,?,?,?,?)").run(p.id, p.trigger, p.text, p.task, p.status, p.created);
    return p;
  }

  resolve(id: string, status: "accepted" | "dismissed"): Proposal {
    const p = this.db.prepare("SELECT * FROM proposals WHERE id=? AND status='proposed'").get(id) as unknown as Proposal | undefined;
    if (!p) throw new Error(`no open proposal ${id}`);
    this.db.prepare("UPDATE proposals SET status=? WHERE id=?").run(status, id);
    return { ...p, status };
  }
}

export function watchTriggers(workspace: string, triggers: TriggerSpec[], proposals: Proposals, onProposal: (p: Proposal) => void): () => void {
  const stops: (() => void)[] = [];
  const fire = (t: TriggerSpec) => {
    const p = proposals.offer(t);
    if (p) onProposal(p);
  };
  for (const t of triggers) {
    if (t.everyMinutes) {
      const timer = setInterval(() => fire(t), Math.max(1, t.everyMinutes) * 60_000);
      stops.push(() => clearInterval(timer));
    }
    if (t.watch) {
      let debounce: NodeJS.Timeout | undefined;
      const watcher = watch(resolve(workspace, t.watch), { recursive: true }, () => {
        clearTimeout(debounce);
        debounce = setTimeout(() => fire(t), 2000);
      });
      stops.push(() => (clearTimeout(debounce), watcher.close()));
    }
  }
  return () => stops.forEach((s) => s());
}
