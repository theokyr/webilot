import test from "node:test";
import assert from "node:assert/strict";
import {
  buildFileTree,
  decodeFilePreview,
  draftRange,
  filePreviewLineCount,
  selectionCoversLine,
  selectionsForPath,
} from "../packages/web/src/view/source-browser-model.js";

test("file tree groups shared prefixes and sorts directories before files", () => {
  assert.deepEqual(buildFileTree(["z.ts", "src/z.ts", "src/a.ts", "docs/readme.md"]), [
    {
      kind: "directory",
      name: "docs",
      path: "docs",
      children: [{ kind: "file", name: "readme.md", path: "docs/readme.md" }],
    },
    {
      kind: "directory",
      name: "src",
      path: "src",
      children: [
        { kind: "file", name: "a.ts", path: "src/a.ts" },
        { kind: "file", name: "z.ts", path: "src/z.ts" },
      ],
    },
    { kind: "file", name: "z.ts", path: "z.ts" },
  ]);
});

test("preview decoding removes only the terminal EOF metadata", () => {
  assert.deepEqual(
    decodeFilePreview(
      "one\n[[webilot:eof final-newline-present]]\n[[webilot:eof final-newline-absent]]",
    ),
    {
      lines: ["one", "[[webilot:eof final-newline-present]]"],
      finalNewline: false,
    },
  );
  assert.deepEqual(decodeFilePreview("[[webilot:eof final-newline-present]]"), {
    lines: [""],
    finalNewline: true,
  });
  assert.throws(() => decodeFilePreview("plain source"), /missing its EOF metadata/);
  assert.equal(filePreviewLineCount("line 2\nline 3"), 2);
  assert.equal(filePreviewLineCount("line 2\n[[webilot:eof final-newline-present]]"), 1);
});

test("range helpers preserve disjoint and open-ended saved selections", () => {
  const selections = [
    { index: 1, label: "a.ts:8-", path: "a.ts", start: 8, end: null },
    { index: 2, label: "b.ts:2", path: "b.ts", start: 2, end: 2 },
    { index: 3, label: "a.ts:2-4", path: "a.ts", start: 2, end: 4 },
  ];
  assert.deepEqual(draftRange(9, 3), { start: 3, end: 9 });
  assert.deepEqual(
    selectionsForPath(selections, "a.ts").map((selection) => selection.label),
    ["a.ts:8-", "a.ts:2-4"],
  );
  assert.equal(selectionCoversLine(selections[0]!, 12, 12), true);
  assert.equal(selectionCoversLine(selections[0]!, 7, 12), false);
  assert.equal(selectionCoversLine(selections[2]!, 4, 12), true);
  assert.equal(selectionCoversLine(selections[2]!, 5, 12), false);
});
