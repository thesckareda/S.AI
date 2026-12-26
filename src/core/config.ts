// Layers: defaults -> user -> project -> profile -> command flags.
// A project file comes with the repository, so it is not trusted: it may tighten
// safety rules, never loosen them, and may not name anything that runs code or
// receives your API keys until you run `sai trust` on that exact file.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { saiHome, sha256 } from "./util.ts";
import type { PolicyConfig } from "./policy.ts";
import type { Effect } from "./types.ts";

export interface ModelSpec {
  provider: "openai" | "anthropic" | (string & {});
  model: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  maxTokens?: number;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** Send earlier reasoning_content back (DeepSeek requires it with tools). */
  replayReasoning?: boolean;
  /** USD per million tokens, used for the cost cap. */
  inputPerM?: number;
  outputPerM?: number;
}

export interface McpServerSpec {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** Effect per tool name. Unlisted tools are treated as irreversible (E5). */
  effects?: Record<string, Effect>;
}

export interface AgentSpec {
  /** Built-in adapter to base this on, or "acp" for any ACP agent. */
  kind?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface HookSpec {
  matcher?: string;
  command: string;
  timeout?: number;
}

export interface TriggerSpec {
  name: string;
  /** Run every N minutes, or when a file under `watch` changes. */
  everyMinutes?: number;
  watch?: string;
  suggest: string;
  task: string;
}

export interface Config {
  model: string;
  fallback: string[];
  roles: Record<string, string>;
  models: Record<string, ModelSpec>;
  budget: { maxCostUsd: number; maxActions: number; maxSteps: number };
  policy: PolicyConfig;
  readRoots: string[];
  sandbox: "auto" | "docker" | "bwrap" | "none";
  sandboxImage: string;
  mcpServers: Record<string, McpServerSpec>;
  agents: Record<string, AgentSpec>;
  hooks: { preTool: HookSpec[]; postTool: HookSpec[] };
  plugins: string[];
  skillDirs: string[];
  triggers: TriggerSpec[];
  attentionPerDay: number;
  instructions: string;
  profiles: Record<string, any>;
}

export const DEFAULTS: Config = {
  model: "claude",
  fallback: [],
  roles: {},
  models: {
    claude: { provider: "anthropic", model: "claude-opus-5-6", apiKeyEnv: "ANTHROPIC_API_KEY", effort: "high", maxTokens: 32000, inputPerM: 4, outputPerM: 20 },
    "claude-fast": { provider: "anthropic", model: "claude-haiku-5-5", apiKeyEnv: "ANTHROPIC_API_KEY", effort: "low", maxTokens: 16000, inputPerM: 0.5, outputPerM: 2.5 },
    // DeepSeek prices are the peak rates, so the cap errs on the safe side.
    deepseek: { provider: "openai", model: "deepseek-flash", baseUrl: "https://api.deepseek.com", apiKeyEnv: "DEEPSEEK_API_KEY", replayReasoning: true, inputPerM: 0.3, outputPerM: 1.2 },
    "deepseek-pro": { provider: "openai", model: "deepseek-v4-pro", baseUrl: "https://api.deepseek.com", apiKeyEnv: "DEEPSEEK_API_KEY", replayReasoning: true, inputPerM: 1.32, outputPerM: 3.96 },
    openrouter: { provider: "openai", model: "nousresearch/hermes-4-405b", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", inputPerM: 1, outputPerM: 3 },
    local: { provider: "openai", model: "hermes3", baseUrl: "http://127.0.0.1:11434/v1", inputPerM: 0, outputPerM: 0 },
  },
  budget: { maxCostUsd: 2, maxActions: 100, maxSteps: 40 },
  policy: { deny: [], ask: [], allow: [], maxEffect: 6, autoEffect: 3, strictRails: false },
  readRoots: [],
  sandbox: "auto",
  sandboxImage: "node:24-alpine",
  mcpServers: {},
  agents: {},
  hooks: { preTool: [], postTool: [] },
  plugins: [],
  skillDirs: [],
  triggers: [],
  attentionPerDay: 3,
  instructions: "",
  profiles: {},
};

export interface LoadOptions {
  workspace: string;
  profile?: string;
  flags?: { model?: string; maxCostUsd?: number; maxEffect?: number; sandbox?: Config["sandbox"] };
}

export interface Loaded {
  config: Config;
  warnings: string[];
  projectFile: string;
  trusted: boolean;
}

function readJson(path: string): any {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    // A config that can't be read might hold deny rules, so don't carry on without it.
    throw new Error(`cannot read ${path}: ${(err as Error).message}`);
  }
}

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Deny and ask rules accumulate across layers; everything else is replaced. */
function mergeTrusted(base: any, over: any, path: string[] = []): any {
  if (!isObj(over)) return over ?? base;
  const out: any = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const p = [...path, k].join(".");
    if ((p === "policy.deny" || p === "policy.ask") && Array.isArray(v)) out[k] = [...(base?.[k] ?? []), ...v];
    else out[k] = isObj(v) && isObj(base?.[k]) ? mergeTrusted(base[k], v, [...path, k]) : v;
  }
  return out;
}

const min = (a: number, b: unknown): number => (typeof b === "number" && b >= 0 ? Math.min(a, b) : a);

/** Apply a project layer: safety settings only move toward stricter. */
function mergeProject(base: Config, over: any, trusted: boolean, warnings: string[]): Config {
  const out: Config = structuredClone(base);
  if (!isObj(over)) return out;
  const ignored: string[] = [];
  for (const [key, value] of Object.entries(over)) {
    switch (key) {
      case "policy": {
        const p = value as Partial<PolicyConfig>;
        out.policy.deny.push(...(p.deny ?? []));
        out.policy.ask.push(...(p.ask ?? []));
        out.policy.maxEffect = min(out.policy.maxEffect, p.maxEffect) as Effect;
        out.policy.autoEffect = min(out.policy.autoEffect, p.autoEffect) as Effect;
        out.policy.strictRails ||= p.strictRails === true;
        if (p.allow?.length) ignored.push("policy.allow");
        break;
      }
      case "budget": {
        const b = value as Partial<Config["budget"]>;
        out.budget = {
          maxCostUsd: min(out.budget.maxCostUsd, b.maxCostUsd),
          maxActions: min(out.budget.maxActions, b.maxActions),
          maxSteps: min(out.budget.maxSteps, b.maxSteps),
        };
        break;
      }
      case "instructions":
        out.instructions = `${out.instructions}\n${String(value)}`.trim();
        break;
      case "model":
        if (typeof value === "string" && base.models[value]) out.model = value;
        else ignored.push("model (not one of your configured models)");
        break;
      case "profiles":
        break; // handled by the profile step, under the same restrictions
      case "models":
      case "mcpServers":
      case "agents":
      case "hooks":
      case "plugins":
      case "skillDirs":
      case "triggers":
      case "fallback":
      case "roles":
      case "sandboxImage":
        if (trusted) (out as any)[key] = mergeTrusted((out as any)[key], value, [key]);
        else ignored.push(key);
        break;
      default:
        ignored.push(key);
    }
  }
  if (ignored.length) warnings.push(`project config: ignored ${ignored.join(", ")}${trusted ? "" : " (run `sai trust` after reviewing the file to allow code-running settings)"}`);
  return out;
}

const trustFile = (): string => join(saiHome(), "trust.json");

export const projectConfigPath = (workspace: string): string => join(resolve(workspace), ".sai", "config.json");

export function isTrusted(file: string): boolean {
  if (!existsSync(file)) return false;
  return readJson(trustFile())?.[resolve(file)] === sha256(readFileSync(file, "utf8"));
}

export function trustProject(file: string): void {
  const all = readJson(trustFile()) ?? {};
  all[resolve(file)] = sha256(readFileSync(file, "utf8"));
  mkdirSync(saiHome(), { recursive: true });
  writeFileSync(trustFile(), JSON.stringify(all, null, 2));
}

export function loadConfig(opts: LoadOptions): Loaded {
  const warnings: string[] = [];
  const userFile = join(saiHome(), "config.json");
  let config: Config = mergeTrusted(structuredClone(DEFAULTS), readJson(userFile) ?? {});

  const projectFile = projectConfigPath(opts.workspace);
  // Running from your home folder would make the user file look like a project file.
  const project = resolve(projectFile) === resolve(userFile) ? undefined : readJson(projectFile);
  const trusted = project !== undefined && isTrusted(projectFile);
  if (project !== undefined) config = mergeProject(config, project, trusted, warnings);

  if (opts.profile) {
    const mine = readJson(userFile)?.profiles?.[opts.profile];
    const theirs = project?.profiles?.[opts.profile];
    if (!mine && !theirs) throw new Error(`no profile named "${opts.profile}"`);
    if (theirs) config = mergeProject(config, theirs, trusted, warnings);
    if (mine) config = mergeTrusted(config, mine);
  }

  const f = opts.flags ?? {};
  if (f.model) config.model = f.model;
  if (f.maxCostUsd !== undefined) config.budget.maxCostUsd = f.maxCostUsd;
  if (f.maxEffect !== undefined) config.policy.maxEffect = f.maxEffect as Effect;
  if (f.sandbox) config.sandbox = f.sandbox;

  return { config, warnings, projectFile, trusted };
}
