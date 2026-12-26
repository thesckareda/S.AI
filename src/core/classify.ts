// Turns a shell command or a foreign agent's tool call into an effect class.
// Errs upward: anything not recognised is treated as irreversible.
import { E, type Action, type ActionFlags, type Effect } from "./types.ts";
import { inspectPath, PathError } from "./paths.ts";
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
    const url = pick(args, ["url", "urls", "prompt"]) ?? "";
    let host: string | undefined;
    try {
      host = new URL(url).hostname;
    } catch {}
    return base(E.PUBLIC_READ, `fetch ${clip(url, 200)}`, { egress: true, host });
  }
  if (kind === "search") return base(E.PUBLIC_READ, `search ${clip(pick(args, ["query", "q"]) ?? "", 200)}`, { egress: true });
  if (kind === "read" || kind === "write") {
    const target = pick(args, ["file_path", "filePath", "path", "notebook_path", "dir_path", "directory", "absolute_path"]);
    // A search tool's "pattern" is a regular expression, not a place to look.
    const pattern = pick(args, key === "glob" ? ["pattern", "glob", "include"] : ["glob", "include"]);
    try {
      const info = inspectPath(workspace, target ?? ".", readRoots);
      // A glob like "../../**" reaches outside even when no path argument does.
      const escapes = pattern !== undefined && /(^|[\\/])\.\.([\\/]|$)|^([a-z]:|[\\/]|~)/i.test(pattern);
      const outside = !info.inside || escapes;
      if (kind === "read") {
        return base(E.PRIVATE_READ, `read ${info.path}`, {
          selfModify: info.private,
          outsideWorkspace: outside,
          readsSecret: info.secret,
        });
      }
      const noTarget = target === undefined;
      return base(noTarget ? E.EXTERNAL_IRREVERSIBLE : outside ? E.EXTERNAL_IRREVERSIBLE : E.LOCAL_WRITE,
        noTarget ? `${tool} ${clip(canonical(args), 300)}` : `write ${info.path}`, {
          selfModify: info.control || (noTarget && GUARD_TAMPER.test(canonical(args))),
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
