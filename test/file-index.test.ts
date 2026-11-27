import test from "node:test";
import assert from "node:assert/strict";
import { scorePath } from "../packages/infra/src/file-index.js";

const rank = (query: string, paths: string[]): string[] =>
  paths
    .map((path) => ({ path, score: scorePath(path, query)?.score }))
    .filter((hit): hit is { path: string; score: number } => hit.score !== undefined)
    .sort((a, b) => b.score - a.score)
    .map((hit) => hit.path);

test("a contiguous word beats letters scattered across camel-case boundaries", () => {
  assert.equal(
    rank("npc", ["schemas/animlib/NmFootPhaseCondition_t.h", "scripts/npc/npc_heroes.txt"])[0],
    "scripts/npc/npc_heroes.txt",
  );
});

test("an abbreviation finds its path and a non-subsequence finds nothing", () => {
  assert.deepEqual(rank("srvapi", ["packages/server/src/api.ts", "scripts/vsc-install.mjs"]), [
    "packages/server/src/api.ts",
  ]);
  assert.equal(scorePath("a/b.ts", "zz"), undefined);
});

test("a match inside the file name outranks the same letters in directories", () => {
  assert.equal(rank("index", ["index/other/a.ts", "src/lib/index.ts"])[0], "src/lib/index.ts");
});
