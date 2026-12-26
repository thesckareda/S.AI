// Provenance tracking: did this action's arguments come from untrusted text?
//
// This is a text-match heuristic. A model that re-encodes or paraphrases a value
// gets past it, which is why E5 and E6 actions ask by default anyway.
import { T, type Provenance } from "./types.ts";

const ATOMS = /(https?:\/\/[^\s"'<>)\]]+|[\w.+-]+@[\w-]+(\.[\w-]+)+|\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|app|ai|co|in|xyz|info|example|test)\b)/gi;
const MIN = 8;

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) strings(v, out);
  return out;
}

const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").trim();

export class Taint {
  private untrusted: string[] = [];
  private trusted = "";
  private size = 0;
  /** Text read from files and commands: not distrusted, but not your words either. */
  private content = "";

  addUser(text: string): void {
    this.trusted += `\n${norm(text)}`;
  }

  addUntrusted(text: string): void {
    const n = norm(text);
    this.untrusted.push(n);
    this.size += n.length;
    while (this.size > 4_000_000 && this.untrusted.length > 1) this.size -= this.untrusted.shift()!.length;
  }

  addContent(text: string): void {
    this.content = `${this.content}\n${norm(text)}`.slice(-4_000_000);
  }

  /** A host, or the domain it sits under, that was picked up from something read. */
  hostFromReading(host: string): boolean {
    const labels = norm(host).split(".");
    for (let i = 0; i + 1 < labels.length; i++) {
      const domain = labels.slice(i).join(".");
      if (this.content.includes(domain) || this.untrusted.some((u) => u.includes(domain))) return !this.trusted.includes(domain);
    }
    return false;
  }

  get seenUntrusted(): boolean {
    return this.untrusted.length > 0;
  }

  private fromUntrusted(needle: string): boolean {
    return !this.trusted.includes(needle) && this.untrusted.some((u) => u.includes(needle));
  }

  userMentioned(value: string): boolean {
    return this.trusted.includes(norm(value));
  }

  provenanceOf(args: Record<string, unknown>): Provenance {
    if (!this.seenUntrusted) return T.USER;
    for (const raw of strings(args)) {
      for (const atom of raw.match(ATOMS) ?? []) if (this.fromUntrusted(norm(atom))) return T.UNTRUSTED;
      for (const line of raw.split("\n")) {
        const n = norm(line);
        if (n.length >= MIN && this.fromUntrusted(n)) return T.UNTRUSTED;
      }
    }
    return T.USER;
  }
}
