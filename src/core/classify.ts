// Turns a shell command or a foreign agent's tool call into an effect class.
// Errs upward: anything not recognised is treated as irreversible.
import { statSync } from "node:fs";
import { basename, matchesGlob } from "node:path";
import { checkUrl } from "./net.ts";
import { inspectPath, PathError, survey } from "./paths.ts";
import { E, type Action, type ActionFlags, type Effect } from "./types.ts";
import { canonical, clip } from "./util.ts";

const DESTRUCTIVE: RegExp[] = [
  /\brm\s+(-[a-z]*[rf]|--recursive|--force)/i,
  /\b(rmdir|rd)\s+\/s/i,
  /\bdel\s+(\/[a-z]\s+)*\/[sq]/i,
  /\bremove-item\b.*-(recurse|force)/i,
  /\b(mkfs|diskpart|format\s+[a-z]:|shutdown|reboot)\b/i,
  /\bdd\s+.*\bof=/i,
  /\bgit\s+(push\s+.*(--force|-f\b|--delete)|reset\s+--hard|clean\s+-[a-z]*f|branch\s+-D)/i,
  /\b(drop\s+(table|database|schema)|truncate\s+table|delete\s+from)\b/i,
  /\b(kubectl|helm)\s+(delete|uninstall)\b/i,
  /\bterraform\s+(destroy|apply)\b/i,
  /\bdocker\s+(system\s+prune|volume\s+rm)\b/i,
  />\s*\/dev\/(sd|nvme)/i,
];

/** Commands that could reach the guard itself. */
const GUARD_TAMPER = /(\.sai\b|SAI_HOME|SAI_GATE|\bsai(\.js|\.ts)?\s+(grant|trust|approve|learn|adapters)\b|disableAllHooks|\.claude[\\/]settings|\.codex[\\/]|\.hermes[\\/]config)/i;

const FETCH_EXEC = /\b(curl|wget|iwr|invoke-webrequest|irm)\b[^\n]*(\|\s*(ba|z|da)?sh\b|\|\s*(iex|invoke-expression|python|node|pwsh|powershell))/i;

export function classifyCommand(command: string, sandboxed: boolean): { effect: Effect; flags: ActionFlags; fetchExec: boolean } {
  const destructive = DESTRUCTIVE.some((re) => re.test(command));
  return {
    effect: destructive ? E.DESTRUCTIVE : sandboxed ? E.LOCAL_WRITE : E.EXTERNAL_IRREVERSIBLE,
    flags: {
      selfModify: GUARD_TAMPER.test(command),
      egress: !sandboxed,
      readsSecret: /(\.env\b|id_rsa|id_ed25519|\.aws[\\/]|\.ssh[\\/]|credentials|auth\.json|\bprintenv\b|\benv\s*\|)/i.test(command),
    },
    fetchExec: FETCH_EXEC.test(command),
  };
}

type Kind = "read" | "write" | "shell" | "fetch" | "search" | "internal" | "unknown";

// Tool names used by the supported agents. Unlisted names stay "unknown" (ask).
const KINDS: Record<string, Kind> = {
  read: "read", read_file: "read", glob: "read", grep: "read", ls: "read", list: "read", list_directory: "read",
  notebookread: "read", read_many_files: "read", search_files: "read", grep_search: "read", search_file_content: "read",
  write: "write", edit: "write", multiedit: "write", notebookedit: "write", write_file: "write", patch: "write",
  replace: "write", apply_patch: "write", edit_file: "write", delete_file: "write", move_file: "write",
  bash: "shell", shell: "shell", terminal: "shell", run_shell_command: "shell", exec_command: "shell", execute_code: "shell",
  powershell: "shell", exec: "shell",
  webfetch: "fetch", web_fetch: "fetch", web_extract: "fetch", fetch: "fetch",
  websearch: "search", web_search: "search", google_web_search: "search",
  todowrite: "internal", todoread: "internal", todo: "internal", task: "internal", agent: "internal",
  toolsearch: "internal", update_topic: "internal", exitplanmode: "internal", skill: "internal", question: "internal",
  plan_exit: "internal", invalid: "internal", codesearch: "search", lsp: "read",
};

const pick = (args: Record<string, unknown>, keys: string[]): string | undefined => {
  for (const k of keys) if (typeof args[k] === "string" && args[k]) return args[k] as string;
  return undefined;
};

// Every argument that can name a file. An agent may read a different one from the
// one we would pick, so all of them are judged and the worst answer counts.
const PATH_KEY = /^(file_?path|path|paths|file|files|file_?name|notebook_?path|dir|dir_?path|directory|absolute_?path|dest(ination)?(_?path|_?file)?|target(_?path|_?file|_?dir)?|source(_?path)?|(new|old)_?(path|name)|from|to|locations)$/i;
const CONTENT_SEARCH = ["grep", "grep_search", "search_file_content", "search_files"];
const PATCH_TOOLS = ["patch", "apply_patch"];

function patchTargets(text: string): string[] {
  const marked = [...text.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): *(.+?)\s*$/gm)].map((m) => m[1]!);
  if (marked.length) return marked;
  return [...text.matchAll(/^(?:\+\+\+|---) (?:[ab]\/)?([^\t\n]+?)\s*$/gm)].map((m) => m[1]!).filter((p) => p !== "/dev/null");
}

/** The files a call names. `unclear` means it changes files we can't list. */
function targetsOf(tool: string, args: Record<string, unknown>): { paths: string[]; unclear: boolean } {
  const paths: string[] = [];
  const take = (v: unknown) => {
    if (typeof v === "string" && v) paths.push(v);
    else if (Array.isArray(v)) v.forEach(take);
    else if (v && typeof v === "object") take((v as { path?: unknown }).path);
  };
  let unclear = false;
  for (const [key, value] of Object.entries(args)) {
    if (PATH_KEY.test(key)) take(value);
    else if (PATCH_TOOLS.includes(tool) && /^(patch|patch_?text|diff|input)$/i.test(key) && typeof value === "string") {
      const found = patchTargets(value);
      if (found.length) paths.push(...found);
      else unclear = true;
    }
  }
  return { paths, unclear };
}

/** Would searching this folder show the contents of a credential file? */
function searchesSecrets(folder: string, filters: string[]): boolean {
  try {
    if (!statSync(folder).isDirectory()) return false;
  } catch {
    return false;
  }
  const { secret, truncated } = survey(folder);
  const only = filters.filter((f) => !f.startsWith("!"));
  return truncated || secret.some((p) => !only.length || only.some((f) => matchesGlob(p, f) || matchesGlob(basename(p), f)));
}

function classifyFetch(args: Record<string, unknown>): { effect: Effect; flags: ActionFlags; summary: string } {
  const text = [args.url, args.uri, args.urls, args.prompt].flat().filter((v) => typeof v === "string").join(" ");
  const urls = text.match(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\]]+/gi) ?? [];
  const hosts = new Set<string>();
  let problem = urls.length ? "" : "no address found";
  for (const url of urls) {
    try {
      hosts.add(checkUrl(url).hostname);
    } catch (err) {
      problem = (err as Error).message;
    }
  }
  return {
    effect: problem ? E.EXTERNAL_IRREVERSIBLE : E.PUBLIC_READ,
    flags: { egress: true, host: hosts.size === 1 ? [...hosts][0] : undefined },
    summary: `fetch ${clip(urls.join(" ") || canonical(args), 300)}${problem ? ` (${problem})` : ""}`,
  };
}

/** Maps another agent's tool call onto S.AI's action model. */
export function classifyForeignTool(agent: string, tool: string, args: Record<string, unknown>, workspace: string, readRoots: string[] = []): Action {
  const key = tool.toLowerCase();
  const kind: Kind = KINDS[key] ?? "unknown";
  const name = `${agent}.${key}`;
  const base = (effect: Effect, summary: string, flags: ActionFlags = {}): Action => ({ name, effect, args, summary, flags });

  if (kind === "internal") return base(E.COMPUTE, `${tool}`);
  if (kind === "shell") {
    const command = pick(args, ["command", "cmd", "script", "code"]) ?? (Array.isArray(args.command) ? args.command.join(" ") : "");
    // Another agent's shell is not inside S.AI's sandbox.
    const c = classifyCommand(command || canonical(args), false);
    if (c.fetchExec) c.effect = E.DESTRUCTIVE;
    return base(c.effect, `run: ${clip(command, 300)}`, c.flags);
  }
  if (kind === "fetch") {
    const f = classifyFetch(args);
    return base(f.effect, f.summary, f.flags);
  }
  if (kind === "search") return base(E.PUBLIC_READ, `search ${clip(pick(args, ["query", "q"]) ?? "", 200)}`, { egress: true });
  if (kind === "read" || kind === "write") {
    const named = targetsOf(key, args);
    // A search tool's "pattern" is a regular expression, not a place to look.
    const pattern = pick(args, key === "glob" ? ["pattern", "glob", "include"] : ["glob", "include"]);
    try {
      const infos = (named.paths.length ? named.paths : ["."]).map((t) => inspectPath(workspace, t, readRoots));
      // A glob like "../../**" reaches outside even when no path argument does.
      const escapes = pattern !== undefined && /(^|[\\/])\.\.([\\/]|$)|^([a-z]:|[\\/]|~)/i.test(pattern);
      const outside = escapes || infos.some((i) => !i.inside);
      const where = infos.map((i) => i.path).join(", ");
      if (kind === "read") {
        const filters = [args.glob, args.include, args.file_glob].filter((f): f is string => typeof f === "string" && f !== "");
        const contents = CONTENT_SEARCH.includes(key) && args.target !== "files";
        return base(E.PRIVATE_READ, `read ${where}`, {
          selfModify: infos.some((i) => i.private),
          outsideWorkspace: outside,
          readsSecret: infos.some((i) => i.secret) || (contents && infos.some((i) => searchesSecrets(i.path, filters))),
        });
      }
      const unclear = named.unclear || !named.paths.length;
      return base(unclear || outside ? E.EXTERNAL_IRREVERSIBLE : E.LOCAL_WRITE,
        unclear ? `${tool} ${clip(canonical(args), 300)}` : `write ${where}`, {
          selfModify: (named.paths.length > 0 && infos.some((i) => i.control)) || (unclear && GUARD_TAMPER.test(canonical(args))),
          outsideWorkspace: outside,
        });
    } catch (err) {
      if (!(err instanceof PathError)) throw err;
      return base(E.DESTRUCTIVE, `${tool}: ${err.message}`, { selfModify: true });
    }
  }
  return base(E.EXTERNAL_IRREVERSIBLE, `${tool} ${clip(canonical(args), 300)}`, {
    egress: true,
    selfModify: GUARD_TAMPER.test(canonical(args)),
  });
}
