import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTranscript,
  diffLines,
  diffStats,
  turnFacts,
  turnIds,
  type TranscriptSources,
} from "../transcript.js";

const DIFF = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n";

function stateWith(overrides: Record<string, unknown>): TranscriptSources["state"] {
  return {
    openTurns: [],
    askLedger: [],
    compactions: [],
    selections: [],
    ...overrides,
  } as unknown as TranscriptSources["state"];
}

const request = (turnId: string): string =>
  JSON.stringify({
    turnId,
    requestDigest: "d".repeat(64),
    template: "the template body",
    task: "Do the thing",
    acceptanceCriteria: ["applies cleanly"],
    constraints: { maxFiles: 4, maxOutputTokens: 1000, allowedPaths: ["a.txt"] },
    context: [{ kind: "source", label: "source:a.txt", estimatedTokens: 12 }],
  });

const response = (turnId: string): string =>
  JSON.stringify({
    turnId,
    status: "complete",
    summary: "Changed it",
    actions: [{ type: "patch", summary: "swap", unifiedDiff: DIFF }],
    continuation: null,
  });

test("turn facts are reduced from the event log alone", () => {
  const facts = turnFacts([
    { type: "request_built", turnId: "0001", at: "2026-01-01T00:00:00Z" },
    { type: "response_rejected", boundTurnId: "0001" },
    { type: "response_accepted", turnId: "0001", at: "2026-01-01T00:05:00Z", resolvedStale: true },
    { type: "patch_applied", turnId: "0001", code: 0 },
    { type: "request_built", turnId: "0002" },
    { type: "turn_expired", turnId: "0002" },
  ]);
  assert.deepEqual(facts.get("0001"), {
    builtAt: "2026-01-01T00:00:00Z",
    answeredAt: "2026-01-01T00:05:00Z",
    stale: true,
    expired: false,
    discarded: false,
    applied: true,
    rejected: 1,
  });
  assert.equal(facts.get("0002")?.expired, true);
  assert.deepEqual(turnIds([{ type: "request_built", turnId: "0002" }]), ["0002"]);
});

test("a failed patch application is not reported as applied", () => {
  const facts = turnFacts([
    { type: "request_built", turnId: "0001" },
    { type: "patch_applied", turnId: "0001", code: 1 },
  ]);
  assert.equal(facts.get("0001")?.applied, false);
});

test("diff rendering classifies lines without ever executing them", () => {
  const lines = diffLines(DIFF);
  assert.deepEqual(
    lines.map((line) => line.kind),
    ["meta", "meta", "meta", "hunk", "del", "add"],
  );
  assert.deepEqual(diffStats(DIFF), { files: 1, additions: 1, deletions: 1 });
});

test("buildTranscript pairs operator and model views from persisted artifacts", async () => {
  const artifacts = new Map([
    ["0001/request.json", request("0001")],
    ["0001/response.json", response("0001")],
    ["0002/request.json", request("0002")],
  ]);
  const views = await buildTranscript({
    events: [
      { type: "request_built", turnId: "0001", at: "2026-01-01T00:00:00Z" },
      { type: "response_accepted", turnId: "0001", at: "2026-01-01T00:01:00Z" },
      { type: "request_built", turnId: "0002" },
    ],
    state: stateWith({ openTurns: [{ turnId: "0002", destination: "claude" }] }),
    read: (turnId, name) => {
      const held = artifacts.get(`${turnId}/${name}`);
      if (held === undefined) return Promise.reject(new Error("missing"));
      return Promise.resolve(held);
    },
    templateIdOf: (text) => (text === "the template body" ? "implement" : undefined),
  });
  assert.equal(views.length, 2);
  const [first, second] = views;
  assert.equal(first?.operator?.templateId, "implement");
  assert.equal(first?.operator?.open, false);
  assert.equal(first?.model?.summary, "Changed it");
  const patch = first?.model?.actions[0];
  assert.equal(patch?.title, "patch");
  // No review is held for this turn, so applying must not be offered.
  assert.equal(patch?.offerApply, false);
  assert.ok(patch?.diff.length);
  // Model prose is flagged untrusted at construction, never at render time.
  assert.ok(patch?.rows.every((row) => !row.untrusted || row.label.endsWith("from web chat")));
  assert.equal(second?.operator?.open, true);
  assert.equal(second?.operator?.destination, "claude");
  assert.equal(second?.model, undefined);
});

test("an applied patch retires its review buttons even while the review is held", async () => {
  const artifacts = new Map([
    ["0001/request.json", request("0001")],
    ["0001/response.json", response("0001")],
  ]);
  const state = stateWith({
    activeRequest: { turnId: "0001" },
    patchReview: { paths: ["src/a.txt"], additions: 1, deletions: 1 },
  });
  const sources = {
    events: [
      { type: "request_built", turnId: "0001" },
      { type: "response_accepted", turnId: "0001" },
    ],
    state,
    read: (turnId: string, name: string) => {
      const held = artifacts.get(`${turnId}/${name}`);
      if (held === undefined) return Promise.reject(new Error("missing"));
      return Promise.resolve(held);
    },
    templateIdOf: () => "implement",
  };
  const before = await buildTranscript(sources);
  assert.equal(before[0]?.model?.actions[0]?.offerApply, true);
  sources.events.push({ type: "patch_applied", turnId: "0001", code: 0 } as never);
  const after = await buildTranscript(sources);
  assert.equal(after[0]?.model?.actions[0]?.offerApply, false);
  assert.equal(after[0]?.model?.applied, true);
});
