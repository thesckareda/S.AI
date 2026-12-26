// Finds programs on PATH, never in the folder being worked on. Windows searches the
// current folder first, so a repository could otherwise ship its own "docker".
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

// Makes cmd.exe and Node's own lookup skip the current folder, here and in children.
process.env.NoDefaultCurrentDirectoryInExePath = "1";

const within = (root: string, target: string): boolean => {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
};

/** A PATH entry the model or the repository could have put a program in. */
function plantable(dir: string, roots: string[]): boolean {
  return roots.some((root) => {
    if (relative(root, dir) === "") return true;
    // e.g. the project's node_modules/.bin. Not when the "project" is your home folder.
    return !within(root, homedir()) && within(root, dir);
  });
}

/**
 * The full path of a program. A name with a folder in it was written out on
 * purpose and is used as given. An unknown name gives a path that cannot exist,
 * so starting it fails like any missing program.
 */
export function findProgram(name: string, workspace?: string): string {
  if (isAbsolute(name)) return name;
  if (/[\\/]/.test(name)) return resolve(workspace ?? process.cwd(), name);
  const roots = [process.cwd(), ...(workspace ? [workspace] : [])].map((r) => resolve(r));
  const windows = process.platform === "win32";
  const extensions = windows && !extname(name) ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir) || plantable(resolve(dir), roots)) continue;
    for (const ext of extensions) {
      const file = join(dir, name + ext.toLowerCase());
      try {
        if (!statSync(file).isFile()) continue;
        if (!windows) accessSync(file, constants.X_OK);
        return file;
      } catch {}
    }
  }
  return resolve(sep, "sai-program-not-found", name);
}

/** Windows' own tools, by full path. */
export const system32 = (name: string): string => join(process.env.SystemRoot ?? "C:\\Windows", "System32", name);
