// Where does a path really point? Every file check goes through here.
import { lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { saiHome } from "./util.ts";

export interface PathInfo {
  path: string;
  inside: boolean;
  /** Settings of S.AI or another agent: writing them could switch the guard off. */
  control: boolean;
  /** S.AI's own home: grants, trust, keys. Not readable either. */
  private: boolean;
  secret: boolean;
}

export const CONTROL_DIRS = [".sai", ".git", ".claude", ".codex", ".gemini", ".opencode", ".hermes", ".openclaw", ".vscode", ".husky"];
export const CONTROL_FILES = ["opencode.json", "opencode.jsonc", ".mcp.json", "sai.config.json"];
export const SECRET_NAME = /^(\.env(\..+)?|\.npmrc|\.pypirc|\.netrc|_netrc|id_(rsa|dsa|ecdsa|ed25519)|.*\.(pem|key|pfx|p12|kdbx)|credentials(\..+)?|auth\.json|secrets?\..+|.*token.*\.json)$/i;
export const SECRET_DIRS = [".ssh", ".aws", ".gnupg", ".azure", ".kube"];

export class PathError extends Error {}

/** Resolves symlinks on the part that exists, so a link can't point out of the workspace. */
export function realResolve(base: string, input: string): string {
  if (typeof input !== "string" || input.length === 0) throw new PathError("path is empty");
  if (input.includes("\0")) throw new PathError("path contains a null byte");
  if (/^[\\/]{2}/.test(input)) throw new PathError("network and device paths are not allowed");
  let rest = input === "~" || input.startsWith("~/") || input.startsWith("~\\") ? join(homedir(), input.slice(1)) : input;
  let abs = resolve(base, rest);
  if (process.platform === "win32") {
    const afterDrive = abs.slice(2);
    if (afterDrive.includes(":")) throw new PathError("alternate data streams are not allowed");
    for (const part of afterDrive.split(sep)) {
      // Windows silently drops trailing dots and spaces, which would dodge name checks.
      if (/[. ]$/.test(part)) throw new PathError("path segments may not end in a dot or space");
      if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(part)) throw new PathError("device names are not allowed");
    }
  }
  return follow(abs, 0);
}

function follow(start: string, hops: number): string {
  let abs = start;
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(abs), ...tail);
    } catch {
      // A link to something that doesn't exist yet still sends a write there.
      let target: string | undefined;
      try {
        if (lstatSync(abs).isSymbolicLink()) target = readlinkSync(abs);
      } catch {}
      if (target !== undefined) {
        if (hops > 20) throw new PathError("too many links");
        return follow(resolve(dirname(abs), target, ...tail), hops + 1);
      }
      const parent = dirname(abs);
      if (parent === abs) return join(abs, ...tail);
      tail.unshift(basename(abs));
      abs = parent;
    }
  }
}

export function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

export function inspectPath(workspace: string, input: string, readRoots: string[] = []): PathInfo {
  const root = realResolve(process.cwd(), workspace);
  const path = realResolve(root, input);
  const inside = isWithin(root, path) || readRoots.some((r) => isWithin(realResolve(root, r), path));
  const parts = path.split(sep).map((p) => p.toLowerCase());
  const name = parts.at(-1) ?? "";
  const isPrivate = isWithin(realResolve(root, saiHome()), path);
  return {
    path,
    inside,
    private: isPrivate,
    control: isPrivate || parts.some((p) => CONTROL_DIRS.includes(p)) || CONTROL_FILES.includes(name),
    secret: SECRET_NAME.test(name) || parts.some((p) => SECRET_DIRS.includes(p)),
  };
}

export interface Survey {
  /** Settings folders and files, relative to the root. */
  control: string[];
  secret: string[];
  /** The tree was too big to look through completely. */
  truncated: boolean;
}

/** Finds settings and credential files anywhere under a folder. Links are not followed. */
export function survey(root: string, limit = 50_000): Survey {
  const found: Survey = { control: [], secret: [], truncated: false };
  let seen = 0;
  const visit = (rel: string, inSecretDir: boolean) => {
    let entries;
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (++seen > limit) return void (found.truncated = true);
      const path = rel ? `${rel}/${e.name}` : e.name;
      const name = e.name.toLowerCase();
      if (CONTROL_DIRS.includes(name) || CONTROL_FILES.includes(name)) found.control.push(path);
      else if (e.isDirectory()) {
        if (name !== "node_modules") visit(path, inSecretDir || SECRET_DIRS.includes(name));
      } else if (e.isFile() && (inSecretDir || SECRET_NAME.test(name))) found.secret.push(path);
    }
  };
  visit("", false);
  return found;
}
