import { readdir, stat } from "node:fs/promises";
import { dirname, parse, resolve } from "node:path";

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function findGitRoot(startPath: string): Promise<string | undefined> {
  let current = resolve(startPath);
  const root = parse(current).root;

  for (;;) {
    if (await exists(resolve(current, ".git"))) return current;
    if (current === root) return undefined;
    current = dirname(current);
  }
}

const SKIP = new Set(["node_modules", ".git", "dist", "out", "build", "target", "bin", "obj"]);

/**
 * Candidate repositories for a workspace folder: the repository it is inside, or, for a folder
 * that merely contains repositories (a `~/src` opened directly), those up to `depth` levels below
 * it. Candidates only — the host resolves each to its canonical root before anything uses it.
 */
export async function repositoriesIn(folder: string, depth = 2): Promise<string[]> {
  const enclosing = await findGitRoot(folder);
  if (enclosing) return [enclosing];
  const found: string[] = [];
  const walk = async (dir: string, left: number): Promise<void> => {
    if (left < 0 || found.length >= 50) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((entry) => entry.name === ".git")) {
      found.push(dir);
      return;
    }
    for (const entry of entries)
      if (entry.isDirectory() && !SKIP.has(entry.name) && !entry.name.startsWith("."))
        await walk(resolve(dir, entry.name), left - 1);
  };
  await walk(folder, depth);
  return found;
}
