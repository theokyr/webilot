import test from "node:test";
import assert from "node:assert/strict";
import { fixture, frame, reply } from "./helpers.js";
import type { ResponseAction } from "../packages/domain/src/protocol.js";

const needsContext = (requests: object[]): [ResponseAction[], Record<string, unknown>] => [
  [{ type: "request_context", requests } as ResponseAction],
  { status: "needs_context" },
];

test("building a request consumes staged source context, whatever the reply status", async () => {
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
  assert.deepEqual(second.request.constraints.allowedPaths, ["b.txt"]);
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
  // Evidence authorizes nothing; only granted selections do.
  assert.deepEqual(second.request.constraints.allowedPaths, []);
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
  await engine.grantAsk("0001.0.0", { path: hits[0]!.path, start: hits[0]!.line, end: hits[0]!.line });
  assert.deepEqual(engine.state.selections, [{ path: "a.txt", start: 2, end: 2 }]);
  assert.equal(engine.state.askLedger[0]!.status, "granted");
});
