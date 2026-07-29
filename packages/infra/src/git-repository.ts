import { spawn } from "node:child_process";
import { lstat, readFile, readlink } from "node:fs/promises";
import { resolve } from "node:path";
import type { FileFingerprint } from "@webilot/domain";
import { sha256, type ProcessResult, type RepositoryPort, type SearchHit } from "@webilot/core";
async function git(root: string, args: string[], stdin?: string): Promise<ProcessResult> {
  return new Promise((resolveResult, reject) => {
    const child = spawn("git", args, {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "",
      stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolveResult({ code: code ?? -1, stdout, stderr }));
    child.stdin.end(stdin);
  });
}
export async function inspectRepository(
  root: string,
): Promise<{ root: string; rootName: string; branch: string; dirty: boolean }> {
  const top = await git(root, ["rev-parse", "--show-toplevel"]);
  if (top.code) throw new Error(`Not a Git repository: ${top.stderr.trim()}`);
  const real = top.stdout.trim();
  const branch = await git(real, ["branch", "--show-current"]);
  const status = await git(real, ["status", "--porcelain"]);
  return {
    root: real,
    rootName: real.replaceAll("\\", "/").split("/").pop() ?? real,
    branch: branch.stdout.trim() || "HEAD",
    dirty: Boolean(status.stdout),
  };
}
export async function checkPatch(root: string, patch: string): Promise<ProcessResult> {
  return git(root, ["apply", "--check", "--whitespace=error-all", "-"], patch);
}
export async function applyPatch(root: string, patch: string): Promise<ProcessResult> {
  return git(root, ["apply", "--whitespace=error-all", "-"], patch);
}
export async function fingerprintPaths(root: string, paths: string[]): Promise<FileFingerprint[]> {
  const out: FileFingerprint[] = [];
  for (const path of paths) {
    const absolute = resolve(root, ...path.split("/"));
    try {
      const info = await lstat(absolute);
      if (info.isSymbolicLink())
        out.push({ path, exists: true, kind: "symlink", target: await readlink(absolute) });
      else if (info.isFile())
        out.push({ path, exists: true, kind: "file", sha256: sha256(await readFile(absolute)) });
      else out.push({ path, exists: true, kind: "other" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT")
        out.push({ path, exists: false, kind: "missing" });
      else throw e;
    }
  }
  return out;
}

export async function listFiles(root: string): Promise<string[]> {
  // -z: a path may contain a newline, which would otherwise desync every entry after it.
  const out = await git(root, ["ls-files", "-co", "--exclude-standard", "-z"]);
  if (out.code) throw new Error(`Cannot list repository files: ${out.stderr.trim()}`);
  const paths = new Set(out.stdout.split("\0").filter(Boolean));
  return [...paths].sort((a, b) => a.localeCompare(b));
}

const SEARCH_MAX_HITS = 50;
const SEARCH_EXCERPT_BYTES = 200;

function capBytes(text: string, max: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return text;
  let end = max;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

export async function searchFixed(
  root: string,
  query: string,
  scope?: string,
): Promise<SearchHit[]> {
  // -F is load-bearing: a model-supplied regular expression is an unreviewable disclosure
  // filter and an unbounded-backtracking hazard. -z prints the path verbatim before a NUL, so
  // a colon in a path cannot be mistaken for the line-number separator.
  const args = ["grep", "--no-color", "-nIFz", "-e", query, "--"];
  if (scope) args.push(scope);
  const out = await git(root, args);
  if (out.code !== 0 && out.code !== 1)
    throw new Error(`Repository search failed: ${out.stderr.trim()}`);
  const hits: SearchHit[] = [];
  for (const record of out.stdout.split("\n")) {
    if (hits.length >= SEARCH_MAX_HITS) break;
    const pathEnd = record.indexOf("\0");
    const lineEnd = pathEnd < 0 ? -1 : record.indexOf("\0", pathEnd + 1);
    if (lineEnd < 0) continue;
    const line = Number(record.slice(pathEnd + 1, lineEnd));
    if (!Number.isSafeInteger(line) || line < 1) continue;
    hits.push({
      path: record.slice(0, pathEnd),
      line,
      excerpt: capBytes(record.slice(lineEnd + 1), SEARCH_EXCERPT_BYTES),
    });
  }
  return hits;
}

export const gitRepository: RepositoryPort = {
  inspect: inspectRepository,
  checkPatch,
  applyPatch,
  fingerprintPaths,
  listFiles,
  searchFixed,
};
