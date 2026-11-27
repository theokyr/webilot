import { spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, sep } from "node:path";

/**
 * The one way any adapter turns a filesystem path into a repository and a repository-relative
 * path. Every comparison happens on real paths from Git itself, so a workspace opened through a
 * symlink, a drive letter in a different case, or a different path separator cannot make one
 * file look like it lives in two repositories.
 */
export interface ResolvedPath {
  /** The canonical repository root: Git's toplevel, resolved through symlinks. */
  root: string;
  /** The path relative to `root`, with forward slashes; "" for the root itself. */
  relative: string;
  /** The superproject root when `root` is a submodule. */
  superproject?: string;
}

function git(cwd: string, args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((done) => {
    const child = spawn("git", args, { cwd, windowsHide: true });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.on("error", () => done({ code: -1, stdout: "" }));
    child.on("close", (code) => done({ code: code ?? -1, stdout }));
  });
}

/** Undefined when the path is not inside a Git working tree. */
export async function resolveRepositoryPath(path: string): Promise<ResolvedPath | undefined> {
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    return undefined;
  }
  const dir = (await stat(real)).isDirectory() ? real : dirname(real);
  const top = await git(dir, ["rev-parse", "--show-toplevel", "--show-superproject-working-tree"]);
  if (top.code) return undefined;
  const [toplevel, superproject] = top.stdout.split("\n").map((line) => line.trim());
  if (!toplevel) return undefined;
  const root = await realpath(toplevel);
  const rel = relative(root, real);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return {
    root,
    relative: rel.split(sep).join("/"),
    ...(superproject ? { superproject: await realpath(superproject) } : {}),
  };
}
