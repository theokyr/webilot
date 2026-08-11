/**
 * Renders what a patch would do, without doing it: the patch is applied by git itself inside a
 * disposable staging directory seeded with copies of the affected files. The worktree is never
 * touched, and the result exists only to be shown in a read-only diff editor.
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface PatchedFile {
  /** Repository-relative posix path, exactly as the verified review names it. */
  path: string;
  /** Current worktree content, or null when the patch creates this file. */
  before: string | null;
  /** Patched content, or null when the patch deletes this file. */
  after: string | null;
}

function gitApply(cwd: string, patch: string): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("git", ["apply", "--whitespace=nowarn", "-"], { cwd });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", rejectPromise);
    child.on("close", (code) =>
      code === 0
        ? resolvePromise()
        : rejectPromise(new Error(`git apply failed in preview (${code}): ${stderr.trim()}`)),
    );
    child.stdin.end(patch);
  });
}

/**
 * `paths` must come from the harness's own verified patch review, never from re-parsing the
 * diff here: this module renders what was already validated, it does not decide anything.
 */
export async function previewPatch(
  root: string,
  patch: string,
  paths: string[],
): Promise<PatchedFile[]> {
  const stage = await mkdtemp(join(tmpdir(), "webilot-preview-"));
  try {
    const before = new Map<string, string | null>();
    for (const path of paths) {
      let content: string | null = null;
      try {
        content = await readFile(join(root, ...path.split("/")), "utf8");
      } catch {
        content = null;
      }
      before.set(path, content);
      if (content !== null) {
        const target = join(stage, ...path.split("/"));
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content);
      }
    }
    await gitApply(stage, patch);
    const files: PatchedFile[] = [];
    for (const path of paths) {
      let after: string | null = null;
      try {
        after = await readFile(join(stage, ...path.split("/")), "utf8");
      } catch {
        after = null;
      }
      files.push({ path, before: before.get(path) ?? null, after });
    }
    return files;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
