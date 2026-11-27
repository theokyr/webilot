import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { listFiles } from "./git-repository.js";

/**
 * One cached inventory per repository. Listing a large repository costs two Git processes and a
 * sort, so it happens once and is reused until the index changes or the listing grows old; every
 * keystroke of a search then costs one pass over an in-memory array instead.
 */
const MAX_AGE_MS = 5000;

export interface PathHit {
  path: string;
  /** Character offsets in `path` that matched, ascending, for highlighting. */
  positions: number[];
  score: number;
}
export interface PathSearch {
  items: PathHit[];
  total: number;
  truncated: boolean;
}

const BOUNDARY = new Set(["/", "_", "-", ".", " "]);

/**
 * fzf-style subsequence scoring. Every query character must appear in order. Matches at the start
 * of a word or path segment, consecutive runs, and matches inside the file name score higher;
 * shorter paths win ties. Returns undefined when the query is not a subsequence.
 */
export function scorePath(
  path: string,
  query: string,
): { score: number; positions: number[] } | undefined {
  const lower = path.toLowerCase();
  const base = lower.lastIndexOf("/") + 1;
  const score = (positions: number[]): number => {
    let total = 0;
    for (let i = 0; i < positions.length; i++) {
      const p = positions[i]!;
      total += 1;
      if (i > 0 && positions[i - 1] === p - 1) total += 8;
      const prev = p === 0 ? "/" : path[p - 1]!;
      const here = path[p]!;
      if (BOUNDARY.has(prev)) total += 6;
      else if (here !== here.toLowerCase() && prev === prev.toLowerCase()) total += 4;
      if (p >= base) total += 2;
      if (p === base) total += 6;
    }
    return total - path.length / 100;
  };
  const greedy = (from: number): number[] | undefined => {
    const positions: number[] = [];
    let at = from;
    for (const char of query) {
      const found = lower.indexOf(char, at);
      if (found === -1) return undefined;
      positions.push(found);
      at = found + 1;
    }
    return positions;
  };
  const first = greedy(0);
  if (!first) return undefined;
  // Candidates: the earliest subsequence, the same placed inside the file name, and every
  // contiguous occurrence — a greedy scan alone takes the first scattered letters and misses
  // the real word later in the path.
  const candidates: number[][] = [first];
  if (base > 0) {
    const named = greedy(base);
    if (named) candidates.push(named);
  }
  for (
    let at = lower.indexOf(query);
    at !== -1 && candidates.length < 12;
    at = lower.indexOf(query, at + 1)
  )
    candidates.push(Array.from(query, (_, i) => at + i));
  let best = { score: score(first), positions: first };
  for (const positions of candidates.slice(1)) {
    const value = score(positions);
    if (value > best.score) best = { score: value, positions };
  }
  return best;
}

export class FileIndex {
  private cached?: { paths: string[]; at: number; stamp: number };
  private building?: Promise<string[]>;
  private readonly indexFile: string | undefined;

  constructor(readonly root: string) {
    const out = spawnSync("git", ["rev-parse", "--git-path", "index"], {
      cwd: root,
      encoding: "utf8",
    });
    this.indexFile = out.status === 0 ? resolve(root, out.stdout.trim()) : undefined;
  }

  private async stamp(): Promise<number> {
    if (!this.indexFile) return 0;
    try {
      return (await stat(this.indexFile)).mtimeMs;
    } catch {
      return 0;
    }
  }

  /** Forces the next read to list again, e.g. after applying a patch. */
  invalidate(): void {
    delete this.cached;
  }

  async list(): Promise<string[]> {
    const stamp = await this.stamp();
    const held = this.cached;
    if (held && held.stamp === stamp && Date.now() - held.at < MAX_AGE_MS) return held.paths;
    // Concurrent callers share one listing rather than each starting their own.
    this.building ??= listFiles(this.root)
      .then((paths) => {
        this.cached = { paths, at: Date.now(), stamp };
        return paths;
      })
      .finally(() => delete this.building);
    return this.building;
  }

  async search(query: string, limit = 200, offset = 0): Promise<PathSearch> {
    const paths = await this.list();
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) {
      const items = paths
        .slice(offset, offset + limit)
        .map((path) => ({ path, positions: [], score: 0 }));
      return { items, total: paths.length, truncated: offset + limit < paths.length };
    }
    const hits: PathHit[] = [];
    for (const path of paths) {
      let score = 0;
      const positions = new Set<number>();
      let ok = true;
      for (const token of tokens) {
        const scored = scorePath(path, token);
        if (!scored) {
          ok = false;
          break;
        }
        score += scored.score;
        for (const position of scored.positions) positions.add(position);
      }
      if (ok) hits.push({ path, score, positions: [...positions].sort((a, b) => a - b) });
    }
    hits.sort(
      (a, b) => b.score - a.score || a.path.length - b.path.length || (a.path < b.path ? -1 : 1),
    );
    return {
      items: hits.slice(offset, offset + limit),
      total: hits.length,
      truncated: offset + limit < hits.length,
    };
  }

  /** The immediate children of `dir` ("" for the root), for browsing without a query. */
  async children(dir: string): Promise<{ dirs: string[]; files: string[] }> {
    const prefix = dir ? `${dir.replace(/\/+$/, "")}/` : "";
    const dirs = new Set<string>();
    const files: string[] = [];
    for (const path of await this.list()) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash === -1) files.push(path);
      else dirs.add(prefix + rest.slice(0, slash));
    }
    return { dirs: [...dirs].sort(), files };
  }
}
