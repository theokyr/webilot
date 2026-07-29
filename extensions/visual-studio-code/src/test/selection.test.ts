import assert from "node:assert/strict";
import test from "node:test";
import { selectionRange } from "../selection.js";

test("selectionRange uses the cursor line for an empty selection", () => {
  assert.deepEqual(
    selectionRange({ isEmpty: true, start: { line: 4 }, end: { line: 4, character: 2 } }),
    {
      start: 5,
      end: 5,
    },
  );
});

test("selectionRange excludes the final line when selection ends at column zero", () => {
  assert.deepEqual(
    selectionRange({ isEmpty: false, start: { line: 2 }, end: { line: 5, character: 0 } }),
    {
      start: 3,
      end: 5,
    },
  );
});

test("selectionRange includes a partially selected final line", () => {
  assert.deepEqual(
    selectionRange({ isEmpty: false, start: { line: 2 }, end: { line: 5, character: 1 } }),
    {
      start: 3,
      end: 6,
    },
  );
});
