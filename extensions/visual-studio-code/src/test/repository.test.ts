import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import test from "node:test";
import { findGitRoot } from "../repository.js";

test("findGitRoot finds a containing .git directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "webilot-vscode-"));
  try {
    const nested = join(root, "packages", "app");
    await mkdir(join(root, ".git"));
    await mkdir(nested, { recursive: true });
    assert.equal(await findGitRoot(nested), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("findGitRoot accepts a .git worktree file", async () => {
  const root = await mkdtemp(join(tmpdir(), "webilot-vscode-"));
  try {
    await writeFile(join(root, ".git"), "gitdir: elsewhere\n");
    assert.equal(await findGitRoot(root), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("findGitRoot stops at a filesystem root without Git metadata", async () => {
  assert.equal(await findGitRoot(parse(tmpdir()).root), undefined);
});
