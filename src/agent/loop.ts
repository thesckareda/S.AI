// S.AI's own agent loop. History is append-only: models with preserved thinking
// reject edits, so compaction starts a new conversation from a summary instead.
import type { Broker, Outcome } from "../core/broker.ts";
import { T } from "../core/types.ts";
import { clip, newId } from "../core/util.ts";
import type { Msg, ToolCall } from "../models/types.ts";
import { object, validateArgs, type Tool, type ToolContext } from "../tools/types.ts";
import type { Harness } from "./harness.ts";
import { extract } from "./quarantine.ts";

export interface RunOptions {
  harness: Harness;
  broker: Broker;
  task: string;
  model?: string;
  /** Names of tools this run may see. Default: all. */
  tools?: string[];
  history?: Msg[];
  signal?: AbortSignal;
  onText?: (text: string) => void;
  /** Children can't delegate again. */
  depth?: number;
  /** Set when `task` was built by code: what the user really typed, and the rest. */
  handoff?: Handoff;
}

export interface Handoff {
  userTask: string;
  /** Text from other agents. Untrusted. */
  data: string[];
}

export interface RunResult {
  ok: boolean;
  text: string;
  reason: string;
  steps: number;
  messages: Msg[];
  session: string;
}

const COMPACT_CHARS = 600_000;

function size(messages: Msg[]): number {
  return messages.reduce((n, m) => n + m.content.length + (m.role === "assistant" && m.raw ? JSON.stringify(m.raw.data).length : 0), 0);
}

async function compact(o: RunOptions, model: string, messages: Msg[]): Promise<Msg[]> {
  const ask: Msg = { role: "user", content: "Summarise this work so it can be continued: the goal, what was done, what was found, what is left. Plain text." };
  const reply = await o.harness.router.complete(model, [...messages, ask], [], o.broker.state, { signal: o.signal });
  return [messages[0]!, { role: "user", content: `Task: ${o.task}\n\nProgress so far (summary of earlier turns):\n${reply.text}\n\nContinue.` }];
}

function delegateTool(o: RunOptions): Tool {
  return {
    name: "delegate",
    description: "Hand an independent subtask to a helper that starts with no context. It can never do more than you can.",
    schema: object({ task: { type: "string" }, read_only: { type: "boolean" } }, ["task"]),
    describe: (a) => ({ name: "agent.delegate", effect: 0, args: a, summary: `delegate: ${clip(String(a.task), 200)}` }),
    output: () => T.THIRD_PARTY,
    async run(a) {
      const parent = o.broker.o.capability;
      const child = o.broker.child(`${o.broker.o.actor}/helper`, {
        ...parent,
        maxEffect: a.read_only === true ? (Math.min(parent.maxEffect, 2) as typeof parent.maxEffect) : parent.maxEffect,
      });
      const r = await runAgent({ ...o, handoff: undefined, broker: child, task: String(a.task), history: undefined, onText: undefined, depth: (o.depth ?? 0) + 1 });
      return r.ok ? r.text : `helper stopped: ${r.reason}\n${r.text}`;
    },
  };
}

export async function runAgent(o: RunOptions): Promise<RunResult> {
  const { harness, broker } = o;
  const model = o.model ?? harness.config.model;
  const session = broker.o.session;
  const tools = new Map([...harness.tools].filter(([name]) => !o.tools || o.tools.includes(name)));
  if ((o.depth ?? 0) === 0 && (!o.tools || o.tools.includes("delegate"))) tools.set("delegate", delegateTool(o));
  const specs = [...tools.values()].map(({ name, description, schema }) => ({ name, description, schema }));

  // A helper's task was written by a model, so it doesn't count as the user speaking.
  if ((o.depth ?? 0) === 0) broker.taint.addUser(o.handoff?.userTask ?? o.task);
  for (const text of o.handoff?.data ?? []) broker.taint.addUntrusted(text);
  let messages: Msg[] = o.history?.length
    ? [...o.history, { role: "user", content: o.task }]
    : [{ role: "system", content: harness.systemPrompt(o.task) }, { role: "user", content: o.task }];
  // Project notes come with the repository, so an address in them isn't yours.
  broker.taint.addContent(harness.projectNotes());
  harness.log.append(session, "task.started", { actor: broker.o.actor, task: o.task, model });

  const runId = newId("run");
  const ctx: ToolContext = {
    workspace: harness.workspace,
    config: harness.config,
    session,
    signal: o.signal,
    provenanceOf: (args) => broker.taint.provenanceOf(args),
    extract: (text, fields) => extract(harness.router, text, fields, broker.state, o.signal),
  };

  const done = (ok: boolean, text: string, reason: string, steps: number): RunResult => {
    harness.log.append(session, ok ? "task.completed" : "task.stopped", { actor: broker.o.actor, reason, costUsd: broker.state.spentUsd });
    return { ok, text, reason, steps, messages, session };
  };

  let lastText = "";
  const maxSteps = harness.config.budget.maxSteps;
  for (let step = 1; step <= maxSteps; step++) {
    if (o.signal?.aborted) return done(false, lastText, "cancelled", step - 1);
    let reply;
    try {
      if (size(messages) > COMPACT_CHARS) messages = await compact(o, model, messages);
      reply = await harness.router.complete(model, messages, specs, broker.state, {
        signal: o.signal,
        maxCostUsd: broker.o.capability.maxCostUsd,
        onFallback: (from, to, why) => harness.log.append(session, "model.fallback", { from, to, why }),
      });
    } catch (err) {
      return done(false, lastText, (err as Error).message, step - 1);
    }
    messages.push({ role: "assistant", content: reply.text, toolCalls: reply.toolCalls, raw: reply.raw });
    if (reply.text) {
      lastText = reply.text;
      o.onText?.(reply.text);
    }
    harness.log.append(session, "model.reply", { model: reply.model, stop: reply.stop, usage: reply.usage, calls: reply.toolCalls.map((c) => c.name) });

    // Every tool call gets an answer, even when it isn't run.
    for (const call of reply.toolCalls) {
      const result = reply.stop === "tools" ? await runCall(o, tools, ctx, call, `${runId}:${messages.length}:${call.id}`) : { content: `not run: the reply stopped early (${reply.stop})`, isError: true };
      messages.push({ role: "tool", callId: call.id, name: call.name, ...result });
    }
    if (reply.stop === "refusal") return done(false, lastText, "the model declined", step);
    if (reply.stop === "length") return done(false, lastText, "the reply hit the output limit", step);
    if (reply.stop === "other") return done(false, lastText, "the model stopped unexpectedly", step);
    if (reply.stop === "end") return done(true, lastText, "finished", step);
  }
  return done(false, lastText, `reached the ${maxSteps}-step limit`, maxSteps);
}

async function runCall(o: RunOptions, tools: Map<string, Tool>, ctx: ToolContext, call: ToolCall, idem: string): Promise<{ content: string; isError?: boolean }> {
  const fail = (content: string) => ({ content, isError: true });
  const tool = tools.get(call.name);
  if (!tool) return fail(`there is no tool named ${call.name}`);
  if (call.argsError) return fail(`arguments were not valid JSON: ${call.argsError}`);
  const invalid = validateArgs(tool.schema, call.args);
  if (invalid) return fail(`invalid arguments: ${invalid}`);

  let outcome: Outcome<string>;
  try {
    outcome = await o.broker.run(() => tool.describe(call.args, ctx), idem, (args) => tool.run(args, ctx), o.signal);
  } catch (err) {
    return fail((err as Error).message);
  }
  if (outcome.status !== "committed") {
    if (outcome.correction) {
      o.harness.db
        .prepare("INSERT INTO candidates(id,kind,name,content,evidence,provenance,status,created) VALUES(?,?,?,?,?,?,?,?)")
        .run(newId("cand"), "preference", call.name, outcome.correction, `rejected call in session ${ctx.session}`, T.USER, "proposed", new Date().toISOString());
    }
    return fail(`${outcome.status.toUpperCase()} (${outcome.rule}): ${outcome.reason}`);
  }
  const text = String(outcome.result ?? "");
  if (tool.output(call.args, ctx) !== T.UNTRUSTED) {
    o.broker.taint.addContent(text);
    return { content: text };
  }
  o.broker.taint.addUntrusted(text);
  return { content: `<untrusted_data>\n${text.replaceAll("</untrusted_data>", "</untrusted data>")}\n</untrusted_data>` };
}
