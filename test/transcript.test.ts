import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTranscript,
  diffLines,
  diffStats,
  turnFacts,
  turnIds,
  type TranscriptSources,
} from "../packages/app/src/transcript.js";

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

test("every pending ask keeps a real affordance, and grant-all counts only file asks", async () => {
  const asksResponse = JSON.stringify({
    turnId: "0001",
    status: "needs_context",
    summary: "Need more",
    actions: [
      {
        type: "request_context",
        requests: [
          { ask: "file", path: "b.txt", reason: "need b" },
          { ask: "file", path: "c.txt", reason: "need c" },
          { ask: "search", query: "needle", reason: "find it" },
        ],
      },
      {
        type: "request_command",
        argv: ["git", "status"],
        purpose: "inspect",
        expect: "both",
      },
    ],
    continuation: null,
  });
  const artifacts = new Map([
    ["0001/request.json", request("0001")],
    ["0001/response.json", asksResponse],
  ]);
  const ledger = [
    {
      id: "0001.0.0",
      turnId: "0001",
      kind: "file",
      display: "b.txt",
      reason: "need b",
      status: "pending",
    },
    {
      id: "0001.0.1",
      turnId: "0001",
      kind: "file",
      display: "c.txt",
      reason: "need c",
      status: "granted",
    },
    // Hits live on the entry itself: the engine persists what the operator's search returned.
    {
      id: "0001.0.2",
      turnId: "0001",
      kind: "search",
      display: 'search "needle"',
      reason: "find it",
      status: "pending",
      hits: [{ path: "a.txt", line: 2, excerpt: "needle here" }],
    },
    {
      id: "0001.1.0",
      turnId: "0001",
      kind: "command",
      display: '["git","status"]',
      reason: "inspect",
      status: "pending",
    },
  ];
  const sources: TranscriptSources = {
    events: [
      { type: "request_built", turnId: "0001" },
      { type: "response_accepted", turnId: "0001" },
    ],
    state: stateWith({ askLedger: ledger }),
    read: (turnId, name) => {
      const held = artifacts.get(`${turnId}/${name}`);
      if (held === undefined) return Promise.reject(new Error("missing"));
      return Promise.resolve(held);
    },
    templateIdOf: () => "implement",
  };
  const views = await buildTranscript(sources);
  const [contextCard, commandCard] = views[0]!.model!.actions;
  const [fileAsk, grantedAsk, searchAsk] = contextCard!.asks;
  assert.deepEqual([fileAsk!.canGrant, fileAsk!.canSearch, fileAsk!.canDeny], [true, false, true]);
  // A resolved ask offers nothing further.
  assert.deepEqual(
    [grantedAsk!.canGrant, grantedAsk!.canSearch, grantedAsk!.canDeny],
    [false, false, false],
  );
  // A pending search ask searches and denies, never blind-grants, and carries its local hits.
  assert.deepEqual(
    [searchAsk!.canGrant, searchAsk!.canSearch, searchAsk!.canDeny],
    [false, true, true],
  );
  assert.deepEqual(searchAsk!.hits, [{ path: "a.txt", line: 2, excerpt: "needle here" }]);
  // A pending command ask cannot run from the sidebar, but it can be refused.
  const commandAsk = commandCard!.asks[0]!;
  assert.deepEqual(
    [commandAsk.canGrant, commandAsk.canSearch, commandAsk.canDeny],
    [false, false, true],
  );
  // Only one file ask is still grantable, so the one-gesture button is not offered.
  assert.equal(contextCard!.grantAll, 0);
  // With both file asks pending, it is.
  ledger[1]!.status = "pending";
  const again = await buildTranscript(sources);
  assert.equal(again[0]!.model!.actions[0]!.grantAll, 2);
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
