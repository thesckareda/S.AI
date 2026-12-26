import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

export const newId = (prefix: string): string => `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 20)}`;

/** Stable JSON: same value, same bytes. Approvals are bound to a hash of this. */
export function canonical(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(",")}}`;
}

/** "fs.*" matches "fs.read"; "*" matches everything; otherwise exact. */
export function matches(pattern: string, name: string): boolean {
  if (pattern === "*" || pattern === name) return true;
  return pattern.endsWith("*") && name.startsWith(pattern.slice(0, -1));
}

export const saiHome = (): string => process.env.SAI_HOME || join(homedir(), ".sai");

const SECRET_PATTERNS = [
  /\b(sk|rk|pk)-(ant-|proj-|or-)?[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /("?(?:api[_-]?key|token|secret|password|passwd)"?\s*[:=]\s*"?)([^"\s,}]{8,})/gi,
];

export function redact(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (match, prefix) => (typeof prefix === "string" && match.length > prefix.length && /[:=]/.test(prefix) ? `${prefix}[redacted]` : "[redacted]"));
  }
  return out;
}

/** Environment for child tools: everything except credentials and S.AI's gate. */
export function scrubbedEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (/(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE)|^SAI_/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

export const clip = (s: string, max: number): string =>
  s.length <= max ? s : `${s.slice(0, max)}\n[truncated ${s.length - max} characters]`;
