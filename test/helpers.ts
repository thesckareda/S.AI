import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Harness } from "../src/agent/harness.ts";
import { loadConfig, type LoadOptions } from "../src/core/config.ts";
import type { ApprovalRequest, Approver } from "../src/core/types.ts";
import { fakeModel, type Script } from "../src/models/fake.ts";

export function temp(): { home: string; ws: string } {
  const root = mkdtempSync(join(tmpdir(), "sai-test-"));
  const home = join(root, "home");
  const ws = join(root, "ws");
  mkdirSync(home);
  mkdirSync(ws);
  process.env.SAI_HOME = home;
  return { home, ws };
}

export function writeJson(file: string, value: unknown): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}

/** Answers every approval the same way and remembers what it was asked. */
export function approver(answer: boolean | ((r: ApprovalRequest) => boolean)): Approver & { asked: ApprovalRequest[] } {
  const asked: ApprovalRequest[] = [];
  return {
    asked,
    async ask(req) {
      asked.push(req);
      const ok = typeof answer === "function" ? answer(req) : answer;
      return { approve: ok, payloadHash: req.payloadHash, by: "test", correction: ok ? undefined : "no thanks" };
    },
  };
}

export async function harness(script: Script = [], o: { answer?: boolean; flags?: LoadOptions["flags"]; user?: object } = {}) {
  const dirs = temp();
  if (o.user) writeJson(join(dirs.home, "config.json"), o.user);
  const who = approver(o.answer ?? false);
  const loaded = loadConfig({ workspace: dirs.ws, flags: { model: "fake", sandbox: "none", ...o.flags } });
  const h = await Harness.create({ workspace: dirs.ws, loaded, approver: who, dbPath: ":memory:" });
  const model = fakeModel("fake", script);
  h.router.set(model);
  return { ...dirs, h, approver: who, model };
}
