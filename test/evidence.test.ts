import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { diff, fixture, frame, reply } from "./helpers.js";

test("every rejected candidate keeps its raw bytes and leaves the turn retryable", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n", "b.txt": "old\n" });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    const { request } = await engine.buildRequest();
    const dir = store.dir(engine.state.sessionId);
    const turns = join(dir, "turns");
    // Prose is not a frame, so it cannot bind and only the binding-independent inbox copy exists.
    const garbage = "Sure! Here is the patch you asked for.";
    await assert.rejects(
      engine.receive(garbage),
      /exactly one raw JSON object or fenced json block/,
    );
    assert.equal(existsSync(join(turns, `${request.turnId}_response.raw.txt`)), false);
    // Bound but refused by patch policy: the turn artifact is written at binding, before any
    // policy stage can reject, so the attempt is recoverable under its own turn as well.
    const unauthorized = frame(
      reply(request, [
        { type: "edit", path: "a.txt", summary: "p", edits: [{ find: "absent", replace: "new" }] },
      ]),
    );
    await assert.rejects(engine.receive(unauthorized), /Find text does not occur in a\.txt/);
    assert.equal(
      await readFile(join(turns, `${request.turnId}_response.raw.txt`), "utf8"),
      unauthorized,
    );
    assert.equal(engine.state.activeResponse, undefined);
    // The same identity remains usable, so a corrected candidate needs no rebuild.
    const good = frame(
      reply(request, [{ type: "patch", summary: "p", unifiedDiff: diff("a.txt", "old", "new") }]),
    );
    assert.equal((await engine.receive(good)).turnId, request.turnId);
    assert.equal(engine.state.nextTurn, 2);
    // Acceptance overwrites the turn artifact, so the inbox is what proves no attempt was
    // erased: one content-addressed file per attempt, each holding its own bytes.
    const inbox = join(dir, "inbox");
    const files = await readdir(inbox);
    const bytes = await Promise.all(files.map((name) => readFile(join(inbox, name), "utf8")));
    assert.deepEqual(bytes.sort(), [garbage, good, unauthorized].sort());
    const events = await readFile(join(dir, "events.jsonl"), "utf8");
    assert.equal(events.match(/"type":"candidate_received"/g)?.length, 3);
    assert.equal(events.match(/"type":"response_rejected"/g)?.length, 2);
    assert.match(events, /"type":"response_accepted"/);
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("a raw JSON response binds and is retained byte-exact", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n" });
  try {
    await engine.setTask("t");
    const { request } = await engine.buildRequest();
    const raw = JSON.stringify(reply(request, [{ type: "note", text: "raw frame" }]));
    const accepted = await engine.receive(raw);
    assert.equal(accepted.turnId, request.turnId);
    assert.equal(accepted.response.summary, "Summary");
    assert.equal(
      await readFile(
        join(store.dir(engine.state.sessionId), "turns", `${request.turnId}_response.raw.txt`),
        "utf8",
      ),
      raw,
    );
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed candidate cannot displace an already accepted response", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n" });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    const { request } = await engine.buildRequest();
    await engine.receive(
      frame(
        reply(request, [
          { type: "patch", summary: "keep me", unifiedDiff: diff("a.txt", "old", "new") },
        ]),
      ),
    );
    await assert.rejects(
      engine.receive(frame(reply(request, [], { sessionId: "wrong", summary: "replace me" }))),
      /identity does not match/,
    );
    const kept = engine.state.activeResponse?.actions[0];
    assert.equal(kept?.type === "patch" ? kept.summary : undefined, "keep me");
    assert.ok(engine.state.activePatch);
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("a repaired candidate is retained separately and recorded", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n" });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    const { request } = await engine.buildRequest();
    // Transport inserted a backslash before an array bracket outside a string.
    const clean = frame(reply(request, [{ type: "note", text: "see x" }]));
    const corrupted = clean.replace('"actions":[', '"actions":\\[');
    assert.notEqual(corrupted, clean);
    await engine.receive(corrupted);
    const turns = await readdir(join(store.dir(engine.state.sessionId), "turns"));
    assert.ok(turns.includes(`${request.turnId}_response.repaired.txt`));
    const events = await readFile(join(store.dir(engine.state.sessionId), "events.jsonl"), "utf8");
    assert.match(events, /"type":"response_repaired"/);
    assert.match(events, /array-bracket-escape/);
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("suggested commands are carried as inert data", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n" });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    const { request } = await engine.buildRequest();
    const { response } = await engine.receive(
      frame(
        reply(request, [
          { type: "suggest_command", command: "rm -rf /", purpose: "validate" },
          { type: "note", text: "done" },
        ]),
      ),
    );
    assert.equal(response.actions[0]?.type, "suggest_command");
    assert.equal(engine.state.activePatch, undefined);
    assert.equal(engine.state.patchReview, undefined);
    // Nothing ran: the repository is untouched and no patch became applicable.
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "old\n");
    await assert.rejects(engine.apply(), /no checked active patch/);
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("changing context invalidates the projection but never orphans an open turn", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n", "b.txt": "old\n" });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    const { request } = await engine.buildRequest();
    await engine.addSelection({ path: "b.txt" });
    assert.equal(engine.state.projection, undefined);
    assert.equal(engine.turns().length, 1);
    // The reply to the request already in the chat still binds, and is not stale: the edit
    // allocated no turn, so the turn it answers is still the newest one.
    const accepted = await engine.receive(frame(reply(request, [{ type: "note", text: "hi" }])));
    assert.equal(accepted.turnId, request.turnId);
    assert.equal(accepted.resolvedStale, false);
    assert.deepEqual(engine.turns(), []);
    // The edit is not retroactive either: authorization stayed with what turn 0001 was told.
    assert.deepEqual(engine.state.activeRequest?.constraints.allowedPaths, ["a.txt"]);
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("a partial response carries its continuation into the next request verbatim", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n" });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    const first = (await engine.buildRequest()).request;
    await engine.receive(
      frame(
        reply(first, [{ type: "note", text: "so far" }], {
          status: "partial",
          continuation: "resume from step 3",
        }),
      ),
    );
    // The first build consumed a.txt; re-staging it must not disturb the carried continuation.
    await engine.addSelection({ path: "a.txt" });
    const second = (await engine.buildRequest()).request;
    const carried = second.context.find((item) => item.label === `continuation:${first.turnId}`);
    assert.equal(carried?.content, "resume from step 3");
    assert.equal(carried?.kind, "instruction");
    assert.equal(carried?.priority, 100);
    // Continuation text is an instruction and never authorizes a path.
    assert.deepEqual(second.constraints.allowedPaths, ["a.txt"]);
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});
