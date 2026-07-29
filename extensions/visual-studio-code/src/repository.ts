import { stat } from "node:fs/promises";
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
