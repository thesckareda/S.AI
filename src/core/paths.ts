// Where does a path really point? Every file check goes through here.
import { realpathSync } from "node:fs";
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

const CONTROL_DIRS = [".sai", ".git", ".claude", ".codex", ".gemini", ".opencode", ".hermes", ".openclaw", ".vscode", ".husky"];
const CONTROL_FILES = ["opencode.json", "opencode.jsonc", ".mcp.json", "sai.config.json"];
const SECRET_NAME = /^(\.env(\..+)?|\.npmrc|\.pypirc|\.netrc|_netrc|id_(rsa|dsa|ecdsa|ed25519)|.*\.(pem|key|pfx|p12|kdbx)|credentials(\..+)?|auth\.json|secrets?\..+|.*token.*\.json)$/i;
const SECRET_DIRS = [".ssh", ".aws", ".gnupg", ".azure", ".kube"];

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
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(abs), ...tail);
    } catch {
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
