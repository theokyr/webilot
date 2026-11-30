import test from "node:test";
import assert from "node:assert/strict";
import { fixture, frame, reply } from "./helpers.js";
import type { ResponseAction } from "../packages/domain/src/protocol.js";

const needsContext = (requests: object[]): [ResponseAction[], Record<string, unknown>] => [
  [{ type: "request_context", requests } as ResponseAction],
  { status: "needs_context" },
];

test("building a request consumes staged source context but keeps what the chat holds editable", async () => {
  const { engine, store, root } = await fixture({ "a.txt": "old\n", "b.txt": "old\n" });
  await engine.setTask("t");
  await engine.addSelection({ path: "a.txt" });
  const first = await engine.buildRequest();
  // Consumed at build, not at receive: the request artifact carries the bytes from here on.
  assert.deepEqual(engine.state.selections, []);
  assert.deepEqual((await store.load(engine.state.sessionId)).selections, []);
  const [actions, overrides] = needsContext([{ ask: "file", path: "b.txt", reason: "need it" }]);
  await engine.receive(frame(reply(first.request, actions, overrides)));
  // A needs_context reply behaves exactly like any other: nothing is silently re-staged.
  assert.deepEqual(engine.state.selections, []);
  // Granting the ask is what stages the next turn's context.
  await engine.grantAsk("0001.0.0");
  assert.deepEqual(engine.state.selections, [{ path: "b.txt" }]);
  const second = await engine.buildRequest();
  // Only b.txt's bytes travel; a.txt stays editable because this chat already holds it.
  assert.deepEqual(
    second.request.context.filter((item) => item.kind === "source").map((item) => item.label),
    ["b.txt"],
  );
  assert.deepEqual(second.request.constraints.allowedPaths, ["b.txt", "a.txt"]);
  assert.deepEqual(engine.state.selections, []);
  void root;
});

test("a compaction build consumes nothing: it packs history, not source", async () => {
  const { engine } = await fixture({ "a.txt": "old\n" });
  await engine.setTask("t");
  await engine.addSelection({ path: "a.txt" });
  await engine.setTemplate("compact");
  await engine.buildRequest();
  assert.deepEqual(engine.state.selections, [{ path: "a.txt" }]);
});

test("grant-all grants every pending file ask and leaves search asks to their own flow", async () => {
  const { engine } = await fixture({
    "a.txt": "old\n",
    "b.txt": "old\n",
    "c.txt": "one\ntwo\n",
  });
  await engine.setTask("t");
  await engine.addSelection({ path: "a.txt" });
  const first = await engine.buildRequest();
  const [actions, overrides] = needsContext([
    { ask: "file", path: "b.txt", reason: "need b" },
    { ask: "file", path: "c.txt", start: 1, end: 2, reason: "need c" },
    { ask: "search", query: "old", reason: "where is it" },
  ]);
  await engine.receive(frame(reply(first.request, actions, overrides)));
  const result = await engine.grantAllAsks();
  assert.deepEqual(result.granted, ["b.txt", "c.txt:1-2"]);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(
    engine.state.askLedger.map((entry) => entry.status),
    ["granted", "granted", "pending"],
  );
  assert.deepEqual(engine.state.selections, [
    { path: "b.txt" },
    { path: "c.txt", start: 1, end: 2 },
  ]);
  // With nothing left pending as a file ask, a second gesture reports so instead of guessing.
  await assert.rejects(engine.grantAllAsks(), /No file asks are pending/);
});

test("two asks resolving to one coordinate both grant; the selection exists once", async () => {
  const { engine } = await fixture({ "a.txt": "old\n", "b.txt": "old\n" });
  await engine.setTask("t");
  await engine.addSelection({ path: "a.txt" });
  const first = await engine.buildRequest();
  const [actions, overrides] = needsContext([
    { ask: "file", path: "b.txt", reason: "one" },
    { ask: "file", path: "b.txt", reason: "and again" },
  ]);
  await engine.receive(frame(reply(first.request, actions, overrides)));
  const { granted, failed } = await engine.grantAllAsks();
  assert.deepEqual(granted, ["b.txt", "b.txt"]);
  assert.deepEqual(failed, []);
  assert.deepEqual(engine.state.selections, [{ path: "b.txt" }]);
});

test("an ask for what the turn's own request already carried refuses as duplicate", async () => {
  const { engine } = await fixture({ "a.txt": "one\ntwo\n" });
  await engine.setTask("t");
  await engine.addSelection({ path: "a.txt" });
  const first = await engine.buildRequest();
  // Staging was consumed by the build, so only the request's own labels can catch this.
  const [actions, overrides] = needsContext([
    { ask: "file", path: "a.txt", reason: "again please" },
    { ask: "file", path: "a.txt", start: 1, end: 1, reason: "a narrower look" },
  ]);
  await engine.receive(frame(reply(first.request, actions, overrides)));
  const [again, narrower] = engine.state.askLedger;
  assert.equal(again!.status, "refused");
  assert.equal(again!.refusal, "duplicate");
  // A different range is a different item and stays the operator's decision.
  assert.equal(narrower!.status, "pending");
});

test("an operator-run search persists its hits and packs them into the next request once", async () => {
  const { engine, store } = await fixture({ "a.txt": "alpha\nneedle here\nomega\n" });
  await engine.setTask("t");
  await engine.addSelection({ path: "a.txt" });
  const first = await engine.buildRequest();
  const [actions, overrides] = needsContext([
    { ask: "search", query: "needle", reason: "find the needle" },
  ]);
  await engine.receive(frame(reply(first.request, actions, overrides)));
  await engine.searchAsk("0001.0.0");
  // The hit list is the answer: it persists on the entry and survives a reload.
  const persisted = (await store.load(engine.state.sessionId)).askLedger[0]!;
  assert.deepEqual(persisted.hits, [{ path: "a.txt", line: 2, excerpt: "needle here" }]);
  // It travels with the next built request as evidence, coordinates only.
  const second = await engine.buildRequest();
  const carried = second.request.context.find((item) => item.label === "search:0001.0.0");
  assert.ok(carried, "the hit list must be packed as a search evidence item");
  assert.equal(carried.kind, "evidence");
  assert.match(carried.content, /a\.txt:2 {2}needle here/);
  // Evidence authorizes nothing: the only editable path is the one the chat was sent as source.
  assert.deepEqual(second.request.constraints.allowedPaths, ["a.txt"]);
  assert.equal(engine.state.askLedger[0]!.carriedIn, second.turnId);
  // Carried once: the chat already holds the bytes, so the next build repeats nothing.
  await engine.setTask("t2");
  const third = await engine.buildRequest();
  assert.equal(
    third.request.context.find((item) => item.label === "search:0001.0.0"),
    undefined,
  );
});

test("a no-match search still packs an explicit no-match answer", async () => {
  const { engine } = await fixture({ "a.txt": "alpha\n" });
  await engine.setTask("t");
  await engine.addSelection({ path: "a.txt" });
  const first = await engine.buildRequest();
  const [actions, overrides] = needsContext([
    { ask: "search", query: "missing-needle", reason: "find it" },
  ]);
  await engine.receive(frame(reply(first.request, actions, overrides)));
  const hits = await engine.searchAsk("0001.0.0");
  assert.deepEqual(hits, []);
  const second = await engine.buildRequest();
  const carried = second.request.context.find((item) => item.label === "search:0001.0.0");
  assert.ok(carried);
  assert.match(carried.content, /no match in this repository/);
});

test("a search ask searches locally and its hit grants as a narrowed selection", async () => {
  const { engine } = await fixture({ "a.txt": "alpha\nneedle here\nomega\n" });
  await engine.setTask("t");
  await engine.addSelection({ path: "a.txt" });
  const first = await engine.buildRequest();
  const [actions, overrides] = needsContext([
    { ask: "search", query: "needle", reason: "find the needle" },
  ]);
  await engine.receive(frame(reply(first.request, actions, overrides)));
  const hits = await engine.searchAsk("0001.0.0");
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.path, "a.txt");
  assert.equal(hits[0]!.line, 2);
  // The search left the ask pending; granting takes an explicit coordinate.
  await engine.grantAsk("0001.0.0", {
    path: hits[0]!.path,
    start: hits[0]!.line,
    end: hits[0]!.line,
  });
  assert.deepEqual(engine.state.selections, [{ path: "a.txt", start: 2, end: 2 }]);
  assert.equal(engine.state.askLedger[0]!.status, "granted");
});

test("a file ask running past EOF attaches what exists and tells the model once", async () => {
  const { engine, store } = await fixture({
    "a.txt": "one\n",
    "b.txt": "l1\nl2\nl3\n",
    "c.txt": "c1\nc2\nc3\nc4\nc5\n",
  });
  await engine.setTask("t");
  await engine.addSelection({ path: "a.txt" });
  const first = await engine.buildRequest();
  const [actions, overrides] = needsContext([
    { ask: "file", path: "b.txt", start: 2, end: 50, reason: "the tail" },
    { ask: "file", path: "c.txt", start: 40, end: 41, reason: "a guess" },
    { ask: "file", path: "a.txt", start: 1, end: 1, reason: "in range" },
  ]);
  await engine.receive(frame(reply(first.request, actions, overrides)));
  const { granted, failed } = await engine.grantAllAsks();
  assert.deepEqual(failed, []);
  assert.equal(granted.length, 3);
  // Running past the end keeps what exists; starting past it slides back, keeping the width.
  assert.deepEqual(engine.state.selections, [
    { path: "b.txt", start: 2, end: 3 },
    { path: "c.txt", start: 4, end: 5 },
    { path: "a.txt", start: 1, end: 1 },
  ]);
  const ledger = (await store.load(engine.state.sessionId)).askLedger;
  assert.deepEqual(
    ledger.map((entry) => [entry.status, entry.supplied]),
    [
      ["granted", "b.txt:2-3"],
      ["granted", "c.txt:4-5"],
      ["granted", undefined],
    ],
  );
  const second = await engine.buildRequest();
  const source = second.request.context.find((item) => item.label === "b.txt:2-3");
  assert.equal(source?.content, "l2\nl3\n[[webilot:eof final-newline-present]]");
  const told = second.request.context.filter((item) => item.label.startsWith("ask-fitted:"));
  assert.deepEqual(
    told.map((item) => item.label),
    ["ask-fitted:0001.0.0", "ask-fitted:0001.0.1"],
  );
  assert.equal(told[0]!.kind, "evidence");
  assert.match(told[0]!.content, /You asked for b\.txt:2-50.*attached instead, as b\.txt:2-3/);
  assert.match(told[1]!.content, /c\.txt:40-41.*as c\.txt:4-5/);
  // Fitting never widens authority beyond the file the model named.
  assert.deepEqual(second.request.constraints.allowedPaths.sort(), ["a.txt", "b.txt", "c.txt"]);
  // Told once: the chat that received the request already holds the notice.
  await engine.setTask("t2");
  const third = await engine.buildRequest();
  assert.equal(
    third.request.context.some((item) => item.label.startsWith("ask-fitted:")),
    false,
  );
});

test("an operator's explicit grant coordinate is never fitted", async () => {
  const { engine } = await fixture({ "a.txt": "alpha\nneedle\n" });
  await engine.setTask("t");
  await engine.addSelection({ path: "a.txt" });
  const first = await engine.buildRequest();
  const [actions, overrides] = needsContext([{ ask: "search", query: "needle", reason: "r" }]);
  await engine.receive(frame(reply(first.request, actions, overrides)));
  await assert.rejects(
    engine.grantAsk("0001.0.0", { path: "a.txt", start: 9, end: 9 }),
    /beyond EOF/,
  );
  assert.equal(engine.state.askLedger[0]!.status, "pending");
});
