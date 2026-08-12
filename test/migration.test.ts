import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requestSchema, responseSchema, NOTE_LIMIT } from "../packages/domain/src/protocol.js";
import { canonicalize, sha256 } from "../packages/core/src/canonical.js";
import {
  contentful,
  convertForeignTurn,
  importForeignSessions,
  type ForeignChatSession,
} from "../packages/core/src/migration.js";
import { SessionStore } from "../packages/infra/src/session-store.js";

const foreign = (over: Partial<ForeignChatSession> = {}): ForeignChatSession => ({
  harness: "vscode-copilot",
  sourceSessionId: "src-1",
  sourcePath: "/somewhere/src-1.jsonl",
  turns: [
    {
      userText: "How does the parser work?",
      parts: [{ kind: "prose", text: "It reads tokens.\nThen it builds a tree." }],
    },
  ],
  ...over,
});

test("a converted turn is a digest-valid request/response pair", () => {
  const turn = convertForeignTurn(
    "abc123",
    7,
    {
      userText: "explain this",
      parts: [
        { kind: "omitted", label: "a reasoning trace" },
        { kind: "prose", text: "The answer." },
      ],
    },
    "repo",
  );
  assert.equal(turn.turnId, "0007");
  const request = requestSchema.parse(turn.request);
  const { requestDigest, ...digestless } = request;
  assert.equal(requestDigest, sha256(canonicalize(digestless)));
  assert.equal(request.task, "explain this");
  const response = responseSchema.parse(turn.response);
  assert.equal(response.status, "complete");
  assert.equal(response.summary, "The answer.");
  assert.deepEqual(
    response.actions.map((a) => (a.type === "note" ? a.text : a.type)),
    ["[imported] Not converted from the source transcript: a reasoning trace.", "The answer."],
  );
});

test("consecutive omissions collapse into one counted note; long prose splits under the limit", () => {
  const long = "x".repeat(NOTE_LIMIT + 5);
  const turn = convertForeignTurn(
    "abc123",
    1,
    {
      userText: "go",
      parts: [
        { kind: "omitted", label: "a tool call" },
        { kind: "omitted", label: "a tool call" },
        { kind: "omitted", label: "file edits" },
        { kind: "prose", text: long },
      ],
    },
    "repo",
  );
  const notes = turn.response!.actions.flatMap((a) => (a.type === "note" ? [a.text ?? ""] : []));
  assert.equal(
    notes[0],
    "[imported] Not converted from the source transcript: a tool call ×2; file edits.",
  );
  assert.equal(notes.length, 3);
  assert.ok(notes.every((note) => note.length <= NOTE_LIMIT));
  assert.equal(notes[1]!.length + notes[2]!.length, long.length);
  responseSchema.parse(turn.response);
});

test("a turn the source never answered converts with no response side", () => {
  const turn = convertForeignTurn("abc123", 2, { userText: "hello?", parts: [] }, "repo");
  assert.equal(turn.response, undefined);
  assert.ok(contentful({ userText: "hello?", parts: [] }));
  assert.ok(!contentful({ userText: "  ", parts: [] }));
  assert.ok(!contentful({ userText: "", parts: [{ kind: "prose", text: " " }] }));
  assert.ok(contentful({ userText: "", parts: [{ kind: "omitted", label: "an image" }] }));
});

test("import persists verifiable sessions, uses source titles, and re-runs import nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "webilot-test-"));
  const store = new SessionStore(root, join(root, ".webilot-home"));
  try {
    const sessions = [
      foreign({ title: "Parser deep dive", createdAt: "2026-01-01T00:00:00.000Z" }),
      foreign({ sourceSessionId: "src-2", title: "Parser deep dive" }),
      foreign({ sourceSessionId: "src-empty", turns: [{ userText: "", parts: [] }] }),
    ];
    const report = await importForeignSessions(store, sessions, "repo");
    assert.equal(report.imported.length, 2);
    assert.equal(report.skippedEmpty, 1);
    assert.equal(report.skippedExisting, 0);
    assert.deepEqual(
      report.imported.map((s) => s.name),
      ["Parser deep dive", "Parser deep dive (2)"],
    );
    const first = report.imported[0]!;
    // The projection loads with a verified event chain, closed turns, and provenance.
    const state = await store.load(first.sessionId);
    assert.equal(state.name, "Parser deep dive");
    assert.equal(state.importedFrom?.harness, "vscode-copilot");
    assert.equal(state.importedFrom?.sourceSessionId, "src-1");
    assert.equal(state.importedFrom?.sourceCreatedAt, "2026-01-01T00:00:00.000Z");
    assert.equal(state.nextTurn, 2);
    assert.deepEqual(state.openTurns, []);
    assert.equal(state.task, "How does the parser work?");
    // Artifacts parse against the strict schemas, exactly as a transcript renderer reads them.
    const request = requestSchema.parse(
      JSON.parse(await store.readArtifact(first.sessionId, "0001_request.json")),
    );
    assert.equal(request.task, "How does the parser work?");
    responseSchema.parse(
      JSON.parse(await store.readArtifact(first.sessionId, "0001_response.json")),
    );
    const events = await store.readEvents(first.sessionId);
    assert.deepEqual(
      events.map((e) => e.type),
      ["session_created", "session_imported", "request_built", "response_accepted"],
    );
    assert.equal(events.find((e) => e.type === "request_built")?.imported, true);
    // The writer lock was released: the directory holds no writer.lock after import.
    await assert.rejects(
      readFile(join(store.dir(first.sessionId), "writer.lock", "owner.json"), "utf8"),
    );
    // A second run finds the recorded provenance and imports nothing.
    const again = await importForeignSessions(store, sessions, "repo");
    assert.equal(again.imported.length, 0);
    assert.equal(again.skippedExisting, 2);
    assert.equal(again.skippedEmpty, 1);
    assert.equal((await store.summaries()).length, 2);
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("a session with no title is named from its first user line", async () => {
  const root = await mkdtemp(join(tmpdir(), "webilot-test-"));
  const store = new SessionStore(root, join(root, ".webilot-home"));
  try {
    const report = await importForeignSessions(store, [foreign()], "repo");
    assert.deepEqual(
      report.imported.map((s) => s.name),
      ["How does the parser work?"],
    );
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});
