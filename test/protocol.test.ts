import test from "node:test";
import assert from "node:assert/strict";
import { requestSchema, responseSchema } from "../packages/domain/src/protocol.js";
const id = { protocol: "webilot/1", sessionId: "s", turnId: "0001", requestDigest: "a".repeat(64) };
test("strict protocol schemas reject unknown fields", () => {
  const request = {
    ...id,
    kind: "request",
    template: "x",
    task: "x",
    acceptanceCriteria: [],
    repository: { rootName: "r", branch: "main", dirty: false },
    constraints: { maxFiles: 1, maxOutputTokens: 1, allowedPaths: [], forbiddenActions: [] },
    context: [],
    extra: true,
  };
  assert.throws(() => requestSchema.parse(request));
});
test("response status relationships are enforced", () => {
  const base = {
    ...id,
    kind: "response",
    status: "needs_context",
    summary: "",
    actions: [],
    continuation: null,
  };
  assert.throws(() => responseSchema.parse(base));
  assert.doesNotThrow(() =>
    responseSchema.parse({
      ...base,
      actions: [{ type: "request_context", requests: [{ path: "a.ts:1-2", reason: "needed" }] }],
    }),
  );
});
test("partial requires continuation and complete forbids it", () => {
  const base = { ...id, kind: "response", summary: "", actions: [] };
  assert.throws(() => responseSchema.parse({ ...base, status: "partial", continuation: null }));
  assert.throws(() => responseSchema.parse({ ...base, status: "complete", continuation: "more" }));
});
