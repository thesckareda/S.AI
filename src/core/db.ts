// One SQLite file holds the event log (source of truth), effect ledger, grants and memory.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { canonical, redact, sha256 } from "./util.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, session TEXT NOT NULL,
  type TEXT NOT NULL, data TEXT NOT NULL, prev TEXT NOT NULL, hash TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'event log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'event log is append-only'); END;
CREATE TABLE IF NOT EXISTS effects(
  id TEXT PRIMARY KEY, idem TEXT NOT NULL UNIQUE, session TEXT NOT NULL, action TEXT NOT NULL,
  effect INTEGER NOT NULL, payload_hash TEXT NOT NULL, status TEXT NOT NULL, detail TEXT, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS grants(
  id TEXT PRIMARY KEY, spec TEXT NOT NULL, created TEXT NOT NULL, expires INTEGER NOT NULL, revoked TEXT, uses INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS memories(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL, content TEXT NOT NULL,
  provenance INTEGER NOT NULL, session TEXT, created TEXT NOT NULL, superseded_by TEXT);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(content, id UNINDEXED);
CREATE TABLE IF NOT EXISTS proposals(
  id TEXT PRIMARY KEY, trigger TEXT NOT NULL, text TEXT NOT NULL, task TEXT NOT NULL, status TEXT NOT NULL, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS candidates(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL,
  evidence TEXT NOT NULL, provenance INTEGER NOT NULL, status TEXT NOT NULL, created TEXT NOT NULL);
`;

export type Db = DatabaseSync;

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
  db.exec(SCHEMA);
  return db;
}

export interface LogEntry {
  seq: number;
  ts: string;
  session: string;
  type: string;
  data: any;
}

export class EventLog {
  db: Db;
  listeners = new Set<(e: LogEntry) => void>();

  constructor(db: Db) {
    this.db = db;
  }

  append(session: string, type: string, data: unknown): LogEntry {
    const ts = new Date().toISOString();
    const body = redact(canonical(data));
    // IMMEDIATE takes the write lock first, so two processes can't fork the hash chain.
    this.db.exec("BEGIN IMMEDIATE");
    let seq: number;
    try {
      const last = this.db.prepare("SELECT hash FROM events ORDER BY seq DESC LIMIT 1").get() as { hash: string } | undefined;
      const prev = last?.hash ?? "";
      const hash = sha256(canonical([prev, ts, session, type, body]));
      const res = this.db.prepare("INSERT INTO events(ts,session,type,data,prev,hash) VALUES(?,?,?,?,?,?)").run(ts, session, type, body, prev, hash);
      seq = Number(res.lastInsertRowid);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    let parsed: unknown = body;
    try {
      parsed = JSON.parse(body);
    } catch {
      // Redaction can leave a string that is no longer JSON; keep the text.
    }
    const entry = { seq, ts, session, type, data: parsed };
    for (const fn of this.listeners) fn(entry);
    return entry;
  }

  read(opts: { session?: string; after?: number; limit?: number } = {}): LogEntry[] {
    const rows = this.db
      .prepare("SELECT seq,ts,session,type,data FROM events WHERE seq > ? AND (? IS NULL OR session = ?) ORDER BY seq DESC LIMIT ?")
      .all(opts.after ?? 0, opts.session ?? null, opts.session ?? null, opts.limit ?? 200) as any[];
    return rows.reverse().map((r) => {
      let data: unknown = r.data;
      try {
        data = JSON.parse(r.data);
      } catch {}
      return { ...r, data };
    });
  }

  /** Recomputes the hash chain. Returns the first bad sequence number, or null. */
  verify(): number | null {
    let prev = "";
    for (const r of this.db.prepare("SELECT * FROM events ORDER BY seq").iterate() as Iterable<any>) {
      if (r.prev !== prev || r.hash !== sha256(canonical([prev, r.ts, r.session, r.type, r.data]))) return r.seq;
      prev = r.hash;
    }
    return null;
  }
}
