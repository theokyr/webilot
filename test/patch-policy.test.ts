import test from "node:test";
import assert from "node:assert/strict";
import { inspectPatch } from "../packages/core/src/patch-policy.js";
const patch = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n";
test("patch facts derive from diff and flag unselected paths", () => {
  assert.deepEqual(inspectPatch(patch, ["a.txt"], 1), {
    paths: ["a.txt"],
    bytes: patch.length,
    additions: 1,
    deletions: 1,
    unselected: [],
  });
  assert.deepEqual(inspectPatch(patch, ["b.txt"], 1).unselected, ["a.txt"]);
});
test("rejects incomplete and unsupported operations", () => {
  assert.throws(() => inspectPatch(patch.slice(0, -1), ["a.txt"], 1), /incomplete/);
  assert.throws(
    () => inspectPatch(patch.replace("--- a/a.txt", "old mode 100644\n--- a/a.txt"), ["a.txt"], 1),
    /unsupported/,
  );
});
test("hunk bodies are consumed by declared counts, not by prefix matching", () => {
  // Content that looks like a header is data. Counting it as one would both
  // misreport locally derived facts and invent a file section.
  const nested =
    "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n" +
    "-+++ b/spoofed.txt\n" +
    "++++ b/spoofed.txt\n" +
    " diff --git a/spoofed.txt b/spoofed.txt\n" +
    "-@@ -1 +1 @@\n" +
    "+@@ -9 +9 @@\n";
  assert.deepEqual(inspectPatch(nested, ["a.txt"], 1), {
    paths: ["a.txt"],
    bytes: Buffer.byteLength(nested),
    additions: 2,
    deletions: 2,
    unselected: [],
  });
});
test("rejects hunks whose body does not match the declared counts", () => {
  const short =
    "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,4 +1,4 @@\n-old\n+new\n";
  assert.throws(() => inspectPatch(short, ["a.txt"], 1), /truncated hunk body/);
  const garbled =
    "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n-old\n+new\ngarbled\n";
  assert.throws(() => inspectPatch(garbled, ["a.txt"], 1), /Malformed hunk body line/);
});
test("enforces the combined patch byte ceiling", () => {
  const body = `@@ -1,${20000} +1,${20000} @@\n${" context\n".repeat(20000)}`;
  const huge = `diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n${body}`;
  assert.ok(Buffer.byteLength(huge) > 131072);
  assert.throws(() => inspectPatch(huge, ["a.txt"], 1), /131,072 byte limit/);
});
test("reads creation and deletion, and rejects traversal outside the repository", () => {
  const created =
    "diff --git a/n.txt b/n.txt\nnew file mode 100644\n--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1 @@\n+new\n";
  assert.deepEqual(inspectPatch(created, ["a.txt"], 1).paths, ["n.txt"]);
  const deleted =
    "diff --git a/a.txt b/a.txt\ndeleted file mode 100644\n--- a/a.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n";
  assert.deepEqual(inspectPatch(deleted, ["a.txt"], 1).paths, ["a.txt"]);
  const escape = patch
    .replaceAll("a/a.txt", "a/../../etc/passwd")
    .replaceAll("b/a.txt", "b/../../etc/passwd");
  assert.throws(() => inspectPatch(escape, ["a.txt"], 1), /Ambiguous repository path/);
});
