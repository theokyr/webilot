import { spawn } from "node:child_process";
import { readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { isIndexablePath, listFiles } from "./git-repository.js";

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

/**
 * Whether two canonical repository roots name the same directory. Windows paths are
 * case-insensitive and accept either separator, so a root reached as `c:\\x` and as `C:/X` is
 * one repository there; elsewhere the real paths must match exactly.
 */
export function sameRoot(a: string, b: string, platform = process.platform): boolean {
  if (platform !== "win32") return a === b;
  const fold = (path: string): string =>
    path.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
  return fold(a) === fold(b);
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

/** More files than this under one external folder is refused rather than walked. */
export const MAX_REFERENCE_FILES = 2000;

/**
 * Absolute real paths of the files under a folder outside the anchored repository. Inside a Git
 * working tree it is Git's own listing (tracked plus untracked, ignore rules honoured); in a plain
 * folder it is a walk that skips hidden entries, symbolic links, and generated directories.
 */
export async function listReferenceFiles(dir: string): Promise<string[]> {
  const real = await realpath(dir);
  const resolved = await resolveRepositoryPath(real);
  if (resolved) {
    const prefix = resolved.relative ? `${resolved.relative}/` : "";
    const files = (await listFiles(resolved.root))
      .filter((path) => path.startsWith(prefix))
      .map((path) => join(resolved.root, ...path.split("/")));
    if (files.length > MAX_REFERENCE_FILES)
      throw new Error(`${dir} holds ${files.length} files; attach a narrower folder`);
    return files;
  }
  const out: string[] = [];
  const walk = async (at: string): Promise<void> => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const path = join(at, entry.name);
      if (entry.isDirectory()) {
        if (!isIndexablePath(`${entry.name}/x`)) continue;
        await walk(path);
      } else if (entry.isFile()) {
        out.push(path);
        if (out.length > MAX_REFERENCE_FILES)
          throw new Error(
            `${dir} holds more than ${MAX_REFERENCE_FILES} files; attach a narrower folder`,
          );
      }
    }
  };
  await walk(real);
  return out.sort();
}
