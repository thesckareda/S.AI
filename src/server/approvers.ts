// Ways of asking a person. None of them lets an agent answer for the user.
import { createInterface } from "node:readline/promises";
import type { ApprovalAnswer, ApprovalRequest, Approver } from "../core/types.ts";
import { canonical } from "../core/util.ts";

const reject = (req: ApprovalRequest, why?: string, by = "system"): ApprovalAnswer => ({ approve: false, payloadHash: req.payloadHash, correction: why, by });

export const rejectAll = (why: string): Approver => ({ ask: async (req) => reject(req, why) });

/** Control characters could repaint the terminal and hide what is being approved. */
export const printable = (s: string): string => s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]|[\u202a-\u202e\u2066-\u2069]/g, "?");

const WHOLE = /^(command|cmd|script|code|url|urls)$/i;
const LIMIT = 100_000;

/** Commands and addresses are never cut. Huge content shows both ends and says so. */
function shownValue(key: string, value: string): string {
  if (WHOLE.test(key) || value.length <= LIMIT) return value;
  const hidden = value.length - LIMIT;
  return `${value.slice(0, LIMIT / 2)}\n!!! ${hidden} CHARACTERS IN THE MIDDLE ARE NOT SHOWN !!!\n${value.slice(-LIMIT / 2)}`;
}

/** The exact payload, rendered by code. Model prose never appears here. */
export function preview(req: ApprovalRequest): string {
  const shown = Object.entries(req.action.args)
    .map(([k, v]) => `  ${k}: ${shownValue(k, typeof v === "string" ? v : canonical(v)).replaceAll("\n", "\n    ")}`)
    .join("\n");
  return printable(`${req.action.summary}\n${shown}`);
}

export const stepUpCode = (req: ApprovalRequest): string => req.payloadHash.slice(0, 6);

export function terminalApprover(): Approver {
  let queue: Promise<unknown> = Promise.resolve();
  return {
    ask(req, signal) {
      const next = queue.then(async (): Promise<ApprovalAnswer> => {
        if (!process.stdin.isTTY) return reject(req, "approval needed but there is no terminal to ask on");
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        try {
          process.stderr.write(`\n--- approval needed (${req.actor}) ---\nE${req.action.effect} ${req.action.name}: ${req.decision.reason}\n${preview(req)}\n`);
          if (req.decision.stepUp) {
            const typed = await rl.question(`Destructive. Type ${stepUpCode(req)} to approve, or say why not: `, { signal });
            return typed.trim() === stepUpCode(req)
              ? { approve: true, payloadHash: req.payloadHash, by: "terminal:step-up" }
              : reject(req, typed.trim() || undefined, "terminal");
          }
          const typed = (await rl.question("Approve? [y = yes / anything else = no, and why]: ", { signal })).trim();
          return /^(y|yes)$/i.test(typed)
            ? { approve: true, payloadHash: req.payloadHash, by: "terminal" }
            : reject(req, /^(n|no)?$/i.test(typed) ? undefined : typed, "terminal");
        } finally {
          rl.close();
        }
      });
      queue = next.catch(() => {});
      return next;
    },
  };
}

export interface Waiting {
  request: ApprovalRequest;
  answer(a: ApprovalAnswer): void;
}

/** Holds requests until the dashboard answers or they expire. */
export class QueueApprover implements Approver {
  waiting = new Map<string, Waiting>();

  ask(request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalAnswer> {
    return new Promise((resolve) => {
      const answer = (a: ApprovalAnswer) => {
        clearTimeout(timer);
        this.waiting.delete(request.id);
        resolve(a);
      };
      const timer = setTimeout(() => answer(reject(request, "approval expired")), Math.max(0, request.expiresAt - Date.now()));
      signal?.addEventListener("abort", () => answer(reject(request, "cancelled")), { once: true });
      this.waiting.set(request.id, { request, answer });
    });
  }
}
