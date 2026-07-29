import test from "node:test";
import assert from "node:assert/strict";
import { addStructuredContext, setSystemPrompt } from "../packages/server/src/api-schema.js";

test("structured source selection is strict and distinguishes whole, closed, and open ranges", () => {
  assert.deepEqual(addStructuredContext.parse({ rev: 1, mode: "whole", path: "notes:12" }), {
    rev: 1,
    mode: "whole",
    path: "notes:12",
  });
  assert.deepEqual(
    addStructuredContext.parse({
      rev: 1,
      mode: "range",
      path: "src/a.ts",
      start: 4,
      end: null,
    }),
    { rev: 1, mode: "range", path: "src/a.ts", start: 4, end: null },
  );
  assert.throws(() =>
    addStructuredContext.parse({
      rev: 1,
      mode: "range",
      path: "src/a.ts",
      start: 4,
    }),
  );
  assert.throws(() =>
    addStructuredContext.parse({
      rev: 1,
      mode: "whole",
      path: "src/a.ts",
      unknown: true,
    }),
  );
});

test("system prompt updates are strict, bounded, and may disable the prompt", () => {
  assert.deepEqual(setSystemPrompt.parse({ rev: 1, systemPrompt: "" }), {
    rev: 1,
    systemPrompt: "",
  });
  assert.throws(() => setSystemPrompt.parse({ rev: 1, systemPrompt: "x".repeat(2001) }));
  assert.throws(() => setSystemPrompt.parse({ rev: 1, systemPrompt: "ok", unknown: true }));
});
