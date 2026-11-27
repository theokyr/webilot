import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { previewPatch } from "../packages/app/src/patch-preview.js";

test("previewPatch renders modification, creation, and deletion without touching the worktree", async () => {
  const root = await mkdtemp(join(tmpdir(), "webilot-preview-test-"));
  try {
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "a.txt"), "old\n");
    await writeFile(join(root, "gone.txt"), "bye\n");
    const patch = [
      "diff --git a/src/a.txt b/src/a.txt",
      "--- a/src/a.txt",
      "+++ b/src/a.txt",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "diff --git a/fresh.txt b/fresh.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/fresh.txt",
      "@@ -0,0 +1 @@",
      "+hello",
      "diff --git a/gone.txt b/gone.txt",
      "deleted file mode 100644",
      "--- a/gone.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-bye",
      "",
    ].join("\n");
    const files = await previewPatch(root, patch, ["src/a.txt", "fresh.txt", "gone.txt"]);
    assert.deepEqual(files, [
      { path: "src/a.txt", before: "old\n", after: "new\n" },
      { path: "fresh.txt", before: null, after: "hello\n" },
      { path: "gone.txt", before: "bye\n", after: null },
    ]);
    // The preview must never write through to the real files.
    assert.equal(await readFile(join(root, "src", "a.txt"), "utf8"), "old\n");
    assert.equal(await readFile(join(root, "gone.txt"), "utf8"), "bye\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("previewPatch refuses a patch git cannot apply", async () => {
  const root = await mkdtemp(join(tmpdir(), "webilot-preview-test-"));
  try {
    await writeFile(join(root, "a.txt"), "different\n");
    const patch = [
      "diff --git a/a.txt b/a.txt",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "",
    ].join("\n");
    await assert.rejects(previewPatch(root, patch, ["a.txt"]), /git apply failed in preview/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
