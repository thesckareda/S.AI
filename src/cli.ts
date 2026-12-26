// The `sai` command.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { Harness } from "./agent/harness.ts";
import { runAgent } from "./agent/loop.ts";
import { bestOf, parallel, review } from "./agent/teams.ts";
import { runAcp } from "./adapters/acp.ts";
import { BUILTIN_ADAPTERS, hermesHome, hermesHookInstalled, hermesHookYaml } from "./adapters/agents.ts";
import { startGate } from "./adapters/gate.ts";
import { detect } from "./adapters/process.ts";
import { resolveAdapter, runExternalAgent } from "./adapters/run.ts";
import { loadConfig, projectConfigPath, trustProject, type Config } from "./core/config.ts";
import { openDb, EventLog } from "./core/db.ts";
import { Grants } from "./core/grants.ts";
import type { GrantSpec } from "./core/policy.ts";
import { T, type Effect } from "./core/types.ts";
import { saiHome } from "./core/util.ts";
import { Learning, draftSkill } from "./learn/learn.ts";
import { KINDS, Memory, projectScope, type MemoryKind } from "./memory/memory.ts";
import type { Msg } from "./models/types.ts";
import { Proposals, watchTriggers } from "./proactive/triggers.ts";
import { loadSkills } from "./skills/skills.ts";
import { detectSandbox } from "./tools/sandbox.ts";
import { printable, QueueApprover, rejectAll, terminalApprover } from "./server/approvers.ts";

const HELP = `sai - one harness for any agent and any model

  sai run "task" [--model NAME | --agent NAME]   do one task
  sai chat                                       keep talking (S.AI's own loop)
  sai team parallel "model:a=task" "agent:b=task"
  sai team review  "task" --actor agent:claude --verifier model:deepseek
  sai team best    "task" --member model:claude --member agent:hermes --judge model:deepseek-pro
  sai doctor [--handshake]                       what is installed and how safe each agent is
  sai serve [--port 4173]                        dashboard, task API, OpenAI-compatible endpoint
  sai acp | sai mcp                              be an ACP agent / an MCP server
  sai watch                                      propose work when triggers fire
  sai proposals [accept|dismiss ID]
  sai memory [add TEXT | edit ID TEXT | rm ID]
  sai skills | sai log [--verify] [--session ID]
  sai grant [list | add ACTION... --days N | revoke ID]
  sai learn [draft SESSION | approve ID | reject ID | rollback ID]
  sai adapters install hermes
  sai init | sai trust
  sai --version

Options: --workspace DIR  --profile NAME  --max-cost USD  --max-effect 0-6
         --sandbox auto|docker|bwrap|none  --trust-agent (cooperative agents)
`;

/** Commands that widen what S.AI may do need a person at a real terminal. */
async function confirm(question: string): Promise<void> {
  if (!process.stdin.isTTY) throw new Error("this command needs you at a terminal; it can't be run by a script or an agent");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await rl.question(`${question} [type yes]: `);
  rl.close();
  if (answer.trim().toLowerCase() !== "yes") throw new Error("not confirmed");
}

export async function main(argv: string[]): Promise<number> {
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      workspace: { type: "string" }, profile: { type: "string" }, model: { type: "string" }, agent: { type: "string" },
      "max-cost": { type: "string" }, "max-effect": { type: "string" }, sandbox: { type: "string" },
      "trust-agent": { type: "boolean" }, handshake: { type: "boolean" }, verify: { type: "boolean" },
      session: { type: "string" }, port: { type: "string" }, days: { type: "string" }, where: { type: "string" },
      "max-grant-effect": { type: "string" }, actor: { type: "string" }, verifier: { type: "string" },
      member: { type: "string", multiple: true }, judge: { type: "string" }, kind: { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  const [command, ...rest] = positionals;
  const out = (s: string) => process.stdout.write(`${s}\n`);
  if (v.version) {
    out(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
    return 0;
  }
  if (!command || v.help) {
    out(HELP);
    return 0;
  }
  const workspace = resolve(v.workspace ?? process.cwd());
  const number = (name: string, raw: string | undefined, lo: number, hi: number) => {
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (!(n >= lo && n <= hi)) throw new Error(`${name} must be between ${lo} and ${hi}`);
    return n;
  };
  const flags = {
    model: v.model,
    maxCostUsd: number("--max-cost", v["max-cost"], 0, 10_000),
    maxEffect: number("--max-effect", v["max-effect"], 0, 6),
    sandbox: v.sandbox as Config["sandbox"] | undefined,
  };
  if (flags.sandbox && !["auto", "docker", "bwrap", "none"].includes(flags.sandbox)) throw new Error("--sandbox must be auto, docker, bwrap or none");
  const load = () => loadConfig({ workspace, profile: v.profile, flags });
  const open = async (approver = terminalApprover()) => {
    const h = await Harness.create({ workspace, loaded: load(), approver });
    for (const w of h.warnings) process.stderr.write(`warning: ${w}\n`);
    return h;
  };
  const stream = (t: string) => process.stdout.write(t);

  switch (command) {
    case "run": {
      const task = rest.join(" ").trim();
      if (!task) throw new Error('usage: sai run "task"');
      const h = await open();
      const abort = new AbortController();
      process.once("SIGINT", () => abort.abort());
      try {
        const r = v.agent
          ? await runExternalAgent(h, v.agent, task, { onText: stream, trustAgent: v["trust-agent"], signal: abort.signal })
          : await runAgent({ harness: h, broker: h.broker(h.config.model), task, onText: (t) => out(t), signal: abort.signal });
        if ("ungated" in r && r.ungated.length) process.stderr.write(`\nwarning: ran without passing S.AI's gate: ${r.ungated.join("; ")}\n`);
        process.stderr.write(`\n[${r.ok ? "done" : "stopped"}: ${r.reason}; session ${r.session}]\n`);
        return r.ok ? 0 : 1;
      } finally {
        await h.close();
      }
    }
    case "chat": {
      if (!process.stdin.isTTY) throw new Error("chat needs a terminal");
      const h = await open();
      const broker = h.broker(h.config.model);
      let history: Msg[] = [];
      out(`S.AI chat with ${h.config.model}. Empty line to quit.`);
      for (;;) {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const task = (await rl.question("\n> ")).trim();
        // Closed while the agent works, so approval prompts have the terminal.
        rl.close();
        if (!task) break;
        const r = await runAgent({ harness: h, broker, task, history, onText: (t) => out(t) });
        history = r.messages;
        if (!r.ok) out(`[stopped: ${r.reason}]`);
      }
      await h.close();
      return 0;
    }
    case "team": {
      const [mode, ...args] = rest;
      const h = await open();
      const events = { onEvent: (l: string) => process.stderr.write(`${l}\n`) };
      try {
        if (mode === "parallel") {
          const jobs = args.map((a) => {
            const i = a.indexOf("=");
            if (i < 1) throw new Error('each job looks like "model:claude=write the tests"');
            return { member: a.slice(0, i), task: a.slice(i + 1) };
          });
          if (!jobs.length) throw new Error("give at least one job");
          const results = await parallel(h, jobs, events);
          for (const r of results) out(`\n## ${r.member} (${r.ok ? "done" : r.reason})\n${r.text}`);
          return results.every((r) => r.ok) ? 0 : 1;
        }
        const task = args.join(" ").trim();
        if (!task) throw new Error("give the team a task");
        if (mode === "review") {
          const r = await review(h, v.actor ?? `model:${h.config.model}`, v.verifier ?? `model:${h.router.role("verifier")}`, task, events);
          out(`${r.result.text}\n\n[${r.verdict.pass ? "verified" : `NOT verified: ${r.verdict.problems}`} after ${r.rounds} round(s)]`);
          return r.verdict.pass ? 0 : 1;
        }
        if (mode === "best") {
          if ((v.member?.length ?? 0) < 2) throw new Error("best needs two or more --member");
          const r = await bestOf(h, v.member!, v.judge ?? `model:${h.router.role("verifier")}`, task, events);
          if (!r.winner) throw new Error(`no member answered: ${r.results.map((x) => x.reason).join("; ")}`);
          out(`${r.winner.text}\n\n[picked ${r.winner.member}]`);
          return 0;
        }
        throw new Error("team modes: parallel, review, best");
      } finally {
        await h.close();
      }
    }
    case "doctor": {
      const h = await open(rejectAll("doctor never approves"));
      const c = h.config;
      out(`workspace  ${workspace}\nconfig     ${saiHome()} + ${projectConfigPath(workspace)}${h.loaded.trusted ? " (trusted)" : ""}`);
      let sandbox: string;
      try {
        sandbox = detectSandbox(c, workspace);
      } catch (e) {
        sandbox = (e as Error).message;
      }
      out(`sandbox    ${sandbox}${sandbox === "none" ? "  (shell commands will always ask; start Docker and pull " + c.sandboxImage + " to sandbox them)" : ""}`);
      out(`event log  ${h.log.verify() === null ? "intact" : "TAMPERED"}\n\nmodels`);
      for (const [name, m] of Object.entries(c.models)) {
        const login = m.apiKeyEnv === "ANTHROPIC_API_KEY" && !m.baseUrl ? "`ant auth login`, or " : "";
        const ready = !m.apiKeyEnv || process.env[m.apiKeyEnv] ? "ready" : `${login}set ${m.apiKeyEnv}`;
        out(`  ${name === c.model ? "*" : " "} ${name.padEnd(14)} ${m.model.padEnd(30)} ${ready}`);
      }
      out("\nagents");
      const names = [...new Set([...BUILTIN_ADAPTERS.map((a) => a.id), ...Object.keys(c.agents)])];
      const found = await Promise.all(names.map(async (n) => ({ n, ...resolveAdapter(h, n) })).map(async (p) => {
        const x = await p;
        return { ...x, detected: await detect(x.spec.command ?? x.adapter.command, workspace) };
      }));
      for (const { n, adapter, spec, detected } of found) {
        const { level, why } = adapter.level(spec);
        out(`  ${n.padEnd(10)} ${detected.installed ? `${level.padEnd(12)} ${why}` : "not installed"}${detected.version ? `\n             ${detected.version}` : ""}`);
      }
      if (v.handshake) {
        out("\nACP handshake (no model calls)");
        for (const { n, spec, adapter, detected } of found) {
          const acpArgs: Record<string, string[]> = { hermes: hermesHookInstalled() ? ["acp", "--accept-hooks"] : ["acp"], opencode: ["acp"], gemini: ["--acp"], openclaw: ["acp"] };
          const args = acpArgs[spec.kind ?? n] ?? (spec.kind === "acp" ? (spec.args ?? []) : undefined);
          if (!args || !detected.installed) continue;
          const broker = h.broker(n);
          const gate = await startGate({ agent: n, broker, workspace });
          const r = await runAcp(
            { task: "", workspace, config: c, spec, broker, gate },
            { command: spec.command ?? adapter.command, args, shareMcp: false, handshakeOnly: true },
          );
          await gate.close();
          out(`  ${n.padEnd(10)} ${r.ok ? "ok" : `failed: ${r.reason.slice(0, 200)}`}`);
        }
      }
      await h.close();
      return 0;
    }
    case "serve": {
      const approver = new QueueApprover();
      const h = await open(approver);
      const { serve } = await import("./server/http.ts");
      const s = await serve(h, approver, number("--port", v.port, 0, 65535) ?? 4173);
      out(`Dashboard (can approve; keep this private):\n  ${s.url}/#token=${s.uiToken}\n`);
      out(`API (cannot approve):\n  base ${s.url}/v1\n  key  ${s.apiToken}\n\nCtrl+C to stop.`);
      await new Promise<void>((r) => process.once("SIGINT", () => r()));
      await s.close();
      await h.close();
      return 0;
    }
    case "acp": {
      const { serveAcp } = await import("./server/acp-agent.ts");
      await serveAcp(process.stdin, process.stdout, { flags });
      return 0;
    }
    case "mcp": {
      const h = await Harness.create({ workspace, loaded: load(), approver: rejectAll("needs approval, which MCP can't ask for; use `sai run` or add a grant") });
      const { serveMcp } = await import("./server/mcp-server.ts");
      await serveMcp(h);
      await h.close();
      return 0;
    }
    case "watch": {
      const h = await open();
      if (!h.config.triggers.length) throw new Error("no triggers configured");
      const proposals = new Proposals(h.db, h.config.attentionPerDay);
      const stopWatching = watchTriggers(workspace, h.config.triggers, proposals, (p) =>
        out(`proposal ${p.id}: ${p.text}\n  run it with: sai proposals accept ${p.id}`),
      );
      out(`watching ${h.config.triggers.length} trigger(s); nothing runs without you. Ctrl+C to stop.`);
      await new Promise<void>((r) => process.once("SIGINT", () => r()));
      stopWatching();
      await h.close();
      return 0;
    }
    case "proposals": {
      const [action, id] = rest;
      const h = await open();
      const proposals = new Proposals(h.db, h.config.attentionPerDay);
      try {
        if (!action) for (const p of proposals.list()) out(`${p.id}  ${p.text}\n    task: ${p.task}`);
        else if (action === "dismiss") proposals.resolve(id!, "dismissed");
        else if (action === "accept") {
          await confirm("Run this proposal's task?");
          const p = proposals.resolve(id!, "accepted");
          const r = await runAgent({ harness: h, broker: h.broker(h.config.model), task: p.task, onText: out });
          return r.ok ? 0 : 1;
        } else throw new Error("proposals [accept|dismiss ID]");
        return 0;
      } finally {
        await h.close();
      }
    }
    case "memory": {
      const [action, ...args] = rest;
      const db = openDb(join(saiHome(), "sai.db"));
      const memory = new Memory(db);
      if (!action) {
        for (const m of memory.list(["user", projectScope(workspace)])) {
          out(`${m.id}  ${m.kind}  ${m.scope === "user" ? "you" : "project"}${m.provenance === T.UNTRUSTED ? "  UNTRUSTED" : ""}  ${m.content}`);
        }
      } else if (action === "add") {
        const kind = (v.kind ?? "semantic") as MemoryKind;
        if (!KINDS.includes(kind)) throw new Error(`--kind: ${KINDS.join(", ")}`);
        out(memory.add({ content: args.join(" "), kind, scope: projectScope(workspace), provenance: T.USER }));
      } else if (action === "edit") out(memory.correct(args[0]!, args.slice(1).join(" ")));
      else if (action === "rm") out(memory.delete(args[0]!) ? "deleted" : "no such memory");
      else throw new Error("memory [add TEXT | edit ID TEXT | rm ID]");
      db.close();
      return 0;
    }
    case "skills": {
      for (const s of loadSkills(workspace, load().config.skillDirs)) out(`${s.name.padEnd(32)} ${s.source.padEnd(8)} ${s.description.slice(0, 90)}`);
      return 0;
    }
    case "log": {
      const db = openDb(join(saiHome(), "sai.db"));
      const log = new EventLog(db);
      if (v.verify) {
        const bad = log.verify();
        out(bad === null ? "intact" : `TAMPERED at event ${bad}`);
        db.close();
        return bad === null ? 0 : 1;
      }
      for (const e of log.read({ session: v.session, limit: 100 })) out(`${e.seq} ${e.ts} ${e.session} ${e.type} ${JSON.stringify(e.data).slice(0, 220)}`);
      db.close();
      return 0;
    }
    case "grant": {
      const [action = "list", ...args] = rest;
      const db = openDb(join(saiHome(), "sai.db"));
      const grants = new Grants(db);
      if (action === "list") for (const g of grants.active()) out(`${g.id}  E${g.spec.maxEffect}  until ${new Date(g.expires).toISOString()}  ${JSON.stringify(g.spec.actions)}  used ${g.uses}`);
      else if (action === "revoke") out(grants.revoke(args[0]!) ? "revoked" : "no such grant");
      else if (action === "add") {
        const spec: GrantSpec = {
          actions: args.map((a) => ({ action: a, ...(v.where ? { where: v.where } : {}) })),
          maxEffect: (number("--max-grant-effect", v["max-grant-effect"], 0, 5) ?? 5) as Effect,
        };
        const days = number("--days", v.days, 1, 365) ?? 7;
        await confirm(`Allow ${args.join(", ")}${v.where ? ` where args match /${v.where}/` : ""} up to E${spec.maxEffect} for ${days} day(s) without asking?`);
        out(grants.add(spec, days).id);
      } else throw new Error("grant [list | add ACTION... | revoke ID]");
      db.close();
      return 0;
    }
    case "learn": {
      const [action, id] = rest;
      const h = await open();
      const learning = new Learning(h.db);
      try {
        if (!action) for (const c of learning.list()) out(`${c.id}  ${c.status.padEnd(12)} ${c.kind}  ${c.name}: ${c.content.slice(0, 100).replaceAll("\n", " ")}`);
        else if (action === "draft") out(await draftSkill(h, id!));
        else if (action === "approve") {
          const c = learning.get(id!);
          out(printable(`${c.kind}: ${c.name}\nfrom: ${c.evidence}${c.provenance === T.UNTRUSTED ? "\nWARNING: drawn from untrusted content. Read every line." : ""}\n\n${c.content}\n`));
          await confirm("Deploy this?");
          out(learning.approve(id!, h.memory, workspace));
        } else if (action === "reject") learning.reject(id!);
        else if (action === "rollback") learning.rollback(id!, h.memory);
        else throw new Error("learn [draft SESSION | approve ID | reject ID | rollback ID]");
        return 0;
      } finally {
        await h.close();
      }
    }
    case "adapters": {
      if (rest[0] !== "install" || rest[1] !== "hermes") throw new Error("usage: sai adapters install hermes");
      if (hermesHookInstalled()) {
        out("already installed");
        return 0;
      }
      const file = join(hermesHome(), "config.yaml");
      const text = existsSync(file) ? readFileSync(file, "utf8") : "";
      const snippet = hermesHookYaml();
      // Merging into an existing hooks block by hand is safer than rewriting your YAML.
      const hasHooks = /^hooks\s*:(?!\s*(\{\s*\}|\[\s*\]|null|~)?\s*$)/m.test(text) || /^hooks\s*:\s*\r?\n[ \t]+\S/m.test(text);
      if (hasHooks) {
        out(`${file} already has a hooks section. Add this entry under it yourself:\n\n${snippet}`);
        return 1;
      }
      out(`Will add to ${file} (a backup is kept):\n\n${snippet}`);
      await confirm("Change your Hermes config? (S.AI then starts Hermes with --accept-hooks, which approves every hook listed there)");
      mkdirSync(dirname(file), { recursive: true });
      if (existsSync(file)) copyFileSync(file, `${file}.before-sai`);
      const cleaned = text.replace(/^hooks\s*:\s*(\{\s*\}|\[\s*\]|null|~)?[ \t]*\r?$\n?/m, "");
      writeFileSync(file, `${cleaned.replace(/\s*$/, "")}\n${snippet}`);
      out("installed. Outside S.AI runs the hook does nothing.");
      return 0;
    }
    case "init": {
      const file = projectConfigPath(workspace);
      if (existsSync(file)) throw new Error(`${file} already exists`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify({ instructions: "", budget: { maxCostUsd: 2 }, policy: { deny: [], ask: [] } }, null, 2)}\n`);
      out(`wrote ${file}`);
      return 0;
    }
    case "trust": {
      const file = projectConfigPath(workspace);
      if (!existsSync(file)) throw new Error(`there is no ${file}`);
      out(printable(readFileSync(file, "utf8")));
      await confirm("Trust this file to add models, agents, MCP servers, hooks and plugins (they run code and may receive API keys)?");
      trustProject(file);
      out("trusted until the file changes");
      return 0;
    }
    default:
      throw new Error(`unknown command "${command}"; see sai --help`);
  }
}
