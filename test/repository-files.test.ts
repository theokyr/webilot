import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.js";
import { fileContext } from "../packages/infra/src/file-context.js";
import {
  gitRepository,
  isIndexablePath,
  listFiles,
  searchFixed,
} from "../packages/infra/src/git-repository.js";
import { SessionStore } from "../packages/infra/src/session-store.js";

async function repository(): Promise<{
  root: string;
  git(...args: string[]): void;
  write(path: string, content?: string): Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), "webilot-files-"));
  const git = (...args: string[]): void => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  const write = async (path: string, content = path): Promise<void> => {
    await mkdir(join(root, ...path.split("/").slice(0, -1)), { recursive: true });
    await writeFile(join(root, ...path.split("/")), content);
  };
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  return { root, git, write };
}

test("repository inventory honors ignore rules and mandatory generated directories", async () => {
  const { root, git, write } = await repository();
  try {
    await write(".gitignore", "*.log\ntracked-ignore.txt\n");
    await write("nested/.gitignore", "drop.txt\n!keep.txt\n");
    await write("src/main.ts");
    await write("tracked-ignore.txt");
    await write("node_modules/pkg/index.js");
    await write("src/BIN/output.dll");
    await write("nested/obj/cache.bin");
    await write("binary/source.cs");
    await write("object/source.cs");
    await write("node_modules-old/source.ts");
    git(
      "add",
      ".gitignore",
      "nested/.gitignore",
      "src/main.ts",
      "binary/source.cs",
      "object/source.cs",
      "node_modules-old/source.ts",
    );
    git("add", "-f", "tracked-ignore.txt", "node_modules", "src/BIN", "nested/obj");
    git("commit", "-qm", "fixture");
    await write(".git/info/exclude", "info-only.txt\n");
    await write(".git/global-excludes", "*.global-ignore\n");
    git("config", "core.excludesFile", join(root, ".git", "global-excludes"));
    await write("visible.txt");
    await write("debug.log");
    await write("info-only.txt");
    await write("nested/drop.txt");
    await write("nested/keep.txt");
    await write("only.global-ignore");
    await write("odd\nname.ts");

    assert.deepEqual(await listFiles(root), [
      ".gitignore",
      "binary/source.cs",
      "nested/.gitignore",
      "nested/keep.txt",
      "node_modules-old/source.ts",
      "object/source.cs",
      "odd\nname.ts",
      "src/main.ts",
      "visible.txt",
    ]);
    const store = new SessionStore(root, join(root, ".webilot-home"));
    const engine = new Engine(root, store, gitRepository, fileContext);
    await engine.open();
    await engine.addSelection({ path: "tracked-ignore.txt" });
    assert.deepEqual(engine.state.selections, [{ path: "tracked-ignore.txt" }]);
    await store.release();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fixed search applies the same ignore and generated-directory policy", async () => {
  const { root, git, write } = await repository();
  try {
    await write(".gitignore", "ignored.txt\n");
    await write("src/visible.ts", "needle\n");
    await write("other/visible.ts", "needle\n");
    await write("ignored.txt", `${"needle\n".repeat(60)}`);
    await write("node_modules/pkg/index.js", "needle\n");
    await write("src/bin/output.dll", "needle\n");
    await write("src/OBJ/output.dll", "needle\n");
    await write("src/binocular.ts", "needle\n");
    await write("odd\nname.ts", "needle\n");
    git("add", "-f", ".");
    git("commit", "-qm", "fixture");

    assert.deepEqual(
      (await searchFixed(root, "needle")).map((hit) => hit.path),
      ["odd\nname.ts", "other/visible.ts", "src/binocular.ts", "src/visible.ts"],
    );
    assert.deepEqual(
      (await searchFixed(root, "needle", "src/**")).map((hit) => hit.path),
      ["src/binocular.ts", "src/visible.ts"],
    );
    assert.deepEqual(await searchFixed(root, "needle", "node_modules/**"), []);
    await assert.rejects(searchFixed(root, "needle", ":(exclude)src/**"), /Unsafe search scope/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("mandatory exclusions match directory components, not similar names or files", () => {
  assert.equal(isIndexablePath("src/node_modules/a.js"), false);
  assert.equal(isIndexablePath("src/OBJ/a.dll"), false);
  assert.equal(isIndexablePath("src/bin/a.dll"), false);
  assert.equal(isIndexablePath("node_modules"), true);
  assert.equal(isIndexablePath("src/binocular.ts"), true);
  assert.equal(isIndexablePath("node_modules-old/a.js"), true);
});
