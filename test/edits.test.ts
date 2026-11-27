import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEdits } from "../packages/core/src/edits/match.js";
import { renderFileDiff } from "../packages/core/src/edits/diff.js";
import { parseLenientDiff } from "../packages/core/src/edits/unified.js";
import { ProtocolRejection } from "../packages/core/src/rejection.js";
import { fixture, frame, reply } from "./helpers.js";

const at = { action: 0, edit: 0 };
const edit = (content: string, find: string, replace: string) =>
  applyEdits(content, [{ find, replace, ...at }], "f.ts");
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof ProtocolRejection, String(e));
    return e.issues[0]!.code;
  }
  assert.fail("expected a refusal");
};

test("an exact find is replaced once and its line reported", () => {
  const out = edit("a\nb\nc\n", "b\n", "B\n");
  assert.equal(out.content, "a\nB\nc\n");
  assert.deepEqual(out.applied, [{ ...at, tier: "exact", line: 2 }]);
  // Substring finds are allowed: the text, not the line, is what is located.
  assert.equal(edit("const x = 1;\n", "= 1", "= 2").content, "const x = 2;\n");
});

test("a find occurring twice is ambiguous and names both lines, even if a looser tier would differ", () => {
  assert.equal(
    code(() => edit("x\ny\nx\n", "x", "z")),
    "edit.ambiguous",
  );
  try {
    edit("x\ny\nx\n", "x", "z");
  } catch (e) {
    assert.deepEqual((e as ProtocolRejection).issues[0]!.detail?.lines, ["1", "3"]);
  }
});

test("trailing whitespace and indentation drift are located and reported as repairs", () => {
  const trailing = edit("if (a) {   \n  go();\n}\n", "if (a) {\n  go();", "if (b) {\n  go();");
  assert.equal(trailing.content, "if (b) {\n  go();\n}\n");
  assert.equal(trailing.applied[0]!.tier, "trailing_whitespace");
  // The model re-indented its copy; the replacement takes the file's real indentation.
  const indented = edit(
    "class A {\n    run() {\n        go();\n    }\n}\n",
    "run() {\n    go();\n}",
    "run() {\n    stop();\n}",
  );
  assert.equal(indented.content, "class A {\n    run() {\n        stop();\n    }\n}\n");
  assert.equal(indented.applied[0]!.tier, "indentation");
});

test("numbered excerpt prefixes copied into a find are stripped only when every line has one", () => {
  const out = edit("one\ntwo\nthree\n", "2 | two\n3 | three", "2 | TWO\n3 | three");
  assert.equal(out.content, "one\nTWO\nthree\n");
  assert.equal(out.applied[0]!.tier, "line_annotations");
  assert.equal(
    code(() => edit("one\ntwo\n", "2 | two\nnope", "x")),
    "edit.not_found",
  );
});

test("a missing find is refused with the closest region as a pointer, not a correction", () => {
  try {
    edit("a\nfunction go() {\n  run();\n}\n", "function go() {\n  walk();\n}", "x");
    assert.fail("expected a refusal");
  } catch (e) {
    const issue = (e as ProtocolRejection).issues[0]!;
    assert.equal(issue.code, "edit.not_found");
    assert.equal(issue.detail?.closestStartLine, 2);
    assert.equal(issue.detail?.closestSimilarity, 67);
    assert.match(issue.suggestions.join(" "), /lines 2-4/);
  }
  assert.equal(
    code(() => edit("a\n", "", "x")),
    "edit.invalid",
  );
});

test("CRLF files stay CRLF when edited with LF text, and the final newline is preserved", () => {
  assert.equal(edit("a\r\nb\r\n", "b\n", "c\n").content, "a\r\nc\r\n");
  assert.equal(edit("a\nb", "b", "c").content, "a\nc");
  // Deleting the last line by whole-line match keeps the file's final newline.
  assert.equal(edit("a\nb\n", "b   ", "").content, "a\n");
});

test("a diff with wrong counts and stale offsets is read as find/replace and relocated", () => {
  const diff = [
    "--- a/f.ts",
    "+++ b/f.ts",
    "@@ -40,2 +40,9 @@", // both counts and the offset are wrong
    " function b() {",
    "-  return 1;",
    "+  return 2;",
    "", // a blank context line that lost its space
    " }",
    "",
  ].join("\n");
  const parsed = parseLenientDiff(diff);
  assert.deepEqual(parsed.repairs, ["blank_context_unprefixed"]);
  const out = applyEdits(
    "function a() {}\nfunction b() {\n  return 1;\n\n}\n",
    parsed.sections[0]!.hunks.map((h, i) => ({ ...h, action: 0, edit: i })),
    "f.ts",
  );
  assert.equal(out.content, "function a() {}\nfunction b() {\n  return 2;\n\n}\n");
});

test("a removed line beginning with dashes is content, not a file header", () => {
  const parsed = parseLenientDiff("--- a/f.md\n+++ b/f.md\n@@ -1 +1 @@\n--- rule\n+=== rule\n");
  assert.deepEqual(parsed.sections[0]!.hunks[0]!.lines, {
    find: ["-- rule"],
    replace: ["=== rule"],
  });
});

/** Every rendered diff must apply with real Git and produce exactly the intended content. */
test("rendered diffs round-trip through git apply", async () => {
  const root = await mkdtemp(join(tmpdir(), "webilot-diff-"));
  const git = (...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  try {
    git("init", "-q");
    let seed = 7;
    const rand = (n: number) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % n;
    const words = ["a", "b", "c", "", "  d", "e;"];
    const lines = (n: number) => Array.from({ length: n }, () => words[rand(words.length)]!);
    for (let round = 0; round < 60; round++) {
      const a = lines(rand(30));
      const b = [...a];
      for (let k = rand(5); k >= 0; k--) {
        const i = rand(b.length + 1);
        if (rand(2)) b.splice(i, rand(3), ...lines(rand(3)));
        else b.splice(i, 0, `new${round}`);
      }
      const finalA = rand(4) ? "\n" : "";
      const finalB = rand(4) ? "\n" : "";
      const before = a.length ? a.join("\n") + finalA : "";
      const after = b.length ? b.join("\n") + finalB : "";
      if (before === "" || after === "") continue;
      await writeFile(join(root, "f.txt"), before);
      const rendered = renderFileDiff("f.txt", before, after);
      if (before === after) {
        assert.equal(rendered.text, "");
        continue;
      }
      const result = spawnSync("git", ["apply", "-"], {
        cwd: root,
        input: rendered.text,
        encoding: "utf8",
      });
      assert.equal(result.status, 0, `${result.stderr}\n${rendered.text}`);
      assert.equal(await readFile(join(root, "f.txt"), "utf8"), after, rendered.text);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("edit, write, and delete actions become one reviewed diff that applies", async () => {
  const { root, store, engine } = await fixture({
    "a.ts": "export const a = 1;\nexport const b = 2;\n",
    "old.txt": "gone\n",
  });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.ts" });
    const { request } = await engine.buildRequest();
    await engine.receive(
      frame(
        reply(request, [
          {
            type: "edit",
            path: "a.ts",
            summary: "s",
            edits: [{ find: "b = 2", replace: "b = 3" }],
          },
          { type: "write", path: "src/new.ts", summary: "s", content: "export {};\n" },
          { type: "delete", path: "old.txt", summary: "s" },
        ]),
      ),
    );
    const review = engine.state.patchReview!;
    assert.deepEqual([...review.paths].sort(), ["a.ts", "old.txt", "src/new.ts"]);
    assert.deepEqual(review.created, ["src/new.ts"]);
    assert.deepEqual(review.deleted, ["old.txt"]);
    assert.deepEqual([...(review.unselected ?? [])].sort(), ["old.txt", "src/new.ts"]);
    await engine.apply();
    assert.equal(
      await readFile(join(root, "a.ts"), "utf8"),
      "export const a = 1;\nexport const b = 3;\n",
    );
    assert.equal(await readFile(join(root, "src", "new.ts"), "utf8"), "export {};\n");
    await assert.rejects(readFile(join(root, "old.txt")));
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("Git metadata, ignored, generated, and symlinked paths are refused before any diff exists", async () => {
  const { root, store, engine, git } = await fixture({
    "a.txt": "old\n",
    ".gitignore": "secret.env\n",
  });
  try {
    await symlink("a.txt", join(root, "link.txt"));
    git("add", "link.txt");
    await engine.setTask("t");
    const { request } = await engine.buildRequest();
    for (const path of [
      ".git/config",
      "secret.env",
      "node_modules/x/index.js",
      "link.txt",
      "../out.txt",
    ]) {
      await assert.rejects(
        engine.receive(
          frame(reply(request, [{ type: "write", path, summary: "s", content: "x\n" }])),
        ),
        (e: Error) => e instanceof ProtocolRejection && e.issues[0]!.code === "patch.path_refused",
        path,
      );
    }
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("a turn binds by its id alone; a digest must agree when given and may be abbreviated", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n" });
  try {
    await engine.setTask("t");
    const one = (await engine.buildRequest()).request;
    const two = (await engine.buildRequest()).request;
    const body = {
      protocol: "webilot/1",
      kind: "response",
      status: "complete",
      summary: "s",
      actions: [],
      continuation: null,
    };
    // Two turns are open, so naming none cannot bind.
    await assert.rejects(
      engine.receive(frame(body)),
      (e: Error) =>
        e instanceof ProtocolRejection && e.issues[0]!.code === "binding.identity_missing",
    );
    // A wrong digest still refuses even with the right turn id.
    await assert.rejects(
      engine.receive(frame({ ...body, turnId: one.turnId, requestDigest: two.requestDigest })),
      (e: Error) =>
        e instanceof ProtocolRejection && e.issues[0]!.code === "binding.digest_mismatch",
    );
    const abbreviated = await engine.receive(
      frame({ ...body, turnId: one.turnId, requestDigest: one.requestDigest.slice(0, 8) }),
    );
    assert.equal(abbreviated.turnId, one.turnId);
    // The stored response carries the harness's identity, not the model's abbreviation.
    assert.equal(abbreviated.response.requestDigest, one.requestDigest);
    // One turn left open: a response naming nothing binds to it, and says so.
    const inferred = await engine.receive(frame(body));
    assert.equal(inferred.turnId, two.turnId);
    assert.ok(inferred.warnings.some((w) => w.includes("bound to")));
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("a model diff git would refuse for its header is accepted, re-rendered, and applies", async () => {
  const source = "line 1\nline 2\nfunction target() {\n  return 'old';\n}\nline 6\n";
  const { root, store, engine } = await fixture({ "t.js": source });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "t.js" });
    const { request } = await engine.buildRequest();
    // Offset 120 and counts 9/9 are fiction; the body is right.
    const unifiedDiff =
      "diff --git a/t.js b/t.js\n--- a/t.js\n+++ b/t.js\n@@ -120,9 +120,9 @@\n function target() {\n-  return 'old';\n+  return 'new';\n }";
    const accepted = await engine.receive(
      frame(reply(request, [{ type: "patch", summary: "p", unifiedDiff }])),
    );
    assert.equal(accepted.turnId, request.turnId);
    assert.match(
      engine.state.activePatch!,
      /^@@ -1,6 \+1,6 @@\n line 1\n line 2\n function target\(\) \{\n- {2}return 'old';\n\+ {2}return 'new';$/m,
    );
    await engine.apply();
    assert.equal(await readFile(join(root, "t.js"), "utf8"), source.replace("'old'", "'new'"));
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});
