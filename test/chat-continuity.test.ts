import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AlreadyAccepted } from "../packages/core/src/engine.js";
import { fixture, frame, reply } from "./helpers.js";
import type { RequestEnvelope, ResponseAction } from "../packages/domain/src/protocol.js";

const ask = (request: RequestEnvelope, requests: object[]): string =>
  frame(
    reply(request, [{ type: "request_context", requests } as ResponseAction], {
      status: "needs_context",
    }),
  );
const item = (request: RequestEnvelope, prefix: string) =>
  request.context.find((x) => x.label.startsWith(prefix));
const sources = (request: RequestEnvelope): string[] =>
  request.context.filter((x) => x.kind === "source").map((x) => x.label);
const status = (engine: { state: { askLedger: { id: string; status: string }[] } }) =>
  Object.fromEntries(engine.state.askLedger.map((e) => [e.id, e.status]));

test("files sent earlier stay editable, so asking for a second file never drops the first", async () => {
  const { engine } = await fixture({ "a.txt": "a\n", "b.txt": "b\n" });
  await engine.setTask("change a and b together");
  await engine.addSelection({ path: "a.txt" });
  const first = (await engine.buildRequest()).request;
  await engine.receive(ask(first, [{ ask: "file", path: "b.txt", reason: "need b" }]));
  await engine.grantAsk("0001.0.0");
  const second = (await engine.buildRequest()).request;
  // Only b's bytes travel; a stays editable and the model is told why.
  assert.deepEqual(sources(second), ["b.txt"]);
  assert.deepEqual(second.constraints.allowedPaths, ["b.txt", "a.txt"]);
  assert.match(item(second, "session:")!.content, /a\.txt \(turn 0001\)/);
  // One atomic change over both files is reviewed with neither flagged as unselected.
  await engine.receive(
    frame(
      reply(second, [
        { type: "edit", path: "a.txt", summary: "a", edits: [{ find: "a", replace: "A" }] },
        { type: "edit", path: "b.txt", summary: "b", edits: [{ find: "b", replace: "B" }] },
      ] as ResponseAction[]),
    ),
  );
  assert.deepEqual(engine.state.patchReview?.paths, ["a.txt", "b.txt"]);
  assert.deepEqual(engine.state.patchReview?.unselected, []);
});

test("a handoff starts a chat that holds no files, so nothing earlier stays editable", async () => {
  const { engine } = await fixture({ "a.txt": "a\n" });
  await engine.setTask("t");
  await engine.addSelection({ path: "a.txt" });
  await engine.buildRequest();
  await engine.armHandoff(true);
  const ported = (await engine.buildRequest()).request;
  assert.deepEqual(ported.constraints.allowedPaths, []);
  assert.equal(item(ported, "session:"), undefined, "a chat's first message has nothing to orient");
});

test("sending past an ask lapses it, so accept-all never grants it beside its own correction", async () => {
  const { engine } = await fixture({ "c.txt": "1\n2\n3\n" });
  await engine.setTask("t");
  await engine.addSelection({ path: "c.txt" });
  const first = (await engine.buildRequest()).request;
  await engine.receive(
    ask(first, [{ ask: "file", path: "c.txt", start: 500, end: 600, reason: "wrong" }]),
  );
  // The operator sends on without granting; the ask lapses rather than lingering as pending.
  const second = (await engine.buildRequest()).request;
  assert.equal(status(engine)["0001.0.0"], "lapsed");
  await engine.receive(
    ask(second, [{ ask: "file", path: "c.txt", start: 1, end: 2, reason: "corrected" }]),
  );
  const granted = await engine.grantAllAsks();
  assert.deepEqual(granted.granted, ["c.txt:1-2"]);
  await assert.rejects(engine.grantAsk("0001.0.0"), /not pending/);
  const third = (await engine.buildRequest()).request;
  assert.deepEqual(sources(third), ["c.txt:1-2"]);
  assert.equal(item(third, "ask-fitted:"), undefined);
  // The lapse is reported once, as information rather than a standing prohibition.
  const outcomes = item(third, "asks:")!;
  assert.match(outcomes.content, /0001 file: c\.txt:500-600 — not answered/);
  await engine.receive(frame(reply(third, [{ type: "note", text: "ok" }])));
  const fourth = (await engine.buildRequest()).request;
  assert.equal(item(fourth, "asks:"), undefined);
});

test("a reply to a later turn supersedes asks still pending from an earlier one, not vice versa", async () => {
  const { engine } = await fixture({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
  await engine.setTask("t");
  const first = (await engine.buildRequest()).request;
  const second = (await engine.buildRequest()).request;
  // Both turns are open: the late reply to the older one adds asks, the newer reply supersedes them.
  await engine.receive(ask(first, [{ ask: "file", path: "a.txt", reason: "older" }]));
  await engine.receive(ask(second, [{ ask: "file", path: "b.txt", reason: "newer" }]));
  assert.deepEqual(status(engine), { "0001.0.0": "superseded", "0002.0.0": "pending" });

  const third = (await engine.buildRequest()).request;
  const fourth = (await engine.buildRequest()).request;
  await engine.receive(ask(fourth, [{ ask: "file", path: "c.txt", reason: "newest" }]));
  await engine.receive(ask(third, [{ ask: "file", path: "a.txt", reason: "late" }]));
  // A late reply to an older turn leaves the newer reply's ask pending beside its own.
  assert.equal(status(engine)["0004.0.0"], "pending");
  assert.equal(status(engine)["0003.0.0"], "pending");
});

test("an edit.not_found on a file the turn carried points at that item, never at an ask", async () => {
  const { engine } = await fixture({ "a.txt": "a\n" });
  await engine.setTask("t");
  await engine.addSelection({ path: "a.txt" });
  const first = (await engine.buildRequest()).request;
  const refused = await engine
    .receive(
      frame(
        reply(first, [
          { type: "edit", path: "a.txt", summary: "s", edits: [{ find: "zzz", replace: "y" }] },
        ] as ResponseAction[]),
      ),
    )
    .then(
      () => assert.fail("must be refused"),
      (e: Error) => e,
    );
  assert.match(refused.message, /Find text does not occur/);
  const suggestions = engine.state.lastRejection!.envelope.errors[0]!.suggestions.join("\n");
  assert.match(suggestions, /in turn 0001's own context as a\.txt/);
  assert.doesNotMatch(suggestions, /request_context/);
  // A model that asks anyway is told once why, and the explanation does not ride forever.
  await engine.receive(ask(first, [{ ask: "file", path: "a.txt", reason: "re-read" }]));
  assert.equal(engine.state.askLedger[0]!.refusal, "duplicate");
  const second = (await engine.buildRequest()).request;
  assert.match(item(second, "asks:")!.content, /already in that turn's own context/);
  assert.deepEqual(second.constraints.allowedPaths, ["a.txt"]);
  await engine.receive(frame(reply(second, [{ type: "note", text: "n" }])));
  const third = (await engine.buildRequest()).request;
  assert.equal(item(third, "asks:"), undefined);
});

test("a follow-up message travels beside the task instead of replacing it", async () => {
  const { engine } = await fixture({ "a.txt": "a\n" });
  await engine.setTask("Rename the helper");
  const first = (await engine.buildRequest()).request;
  assert.equal(item(first, "operator:"), undefined);
  await engine.receive(frame(reply(first, [{ type: "note", text: "n" }])));
  const second = (await engine.buildRequest({ message: "The edit failed; try again." })).request;
  assert.equal(second.task, "Rename the helper");
  const message = item(second, "operator:")!;
  assert.equal(message.label, `operator:${second.turnId}`);
  assert.equal(message.kind, "instruction");
  assert.equal(message.content, "The edit failed; try again.");
  const oriented = item(second, "session:")!.content;
  assert.match(oriented, /Answer it with turnId 0002/);
  assert.match(oriented, /task is unchanged since turn 0001/);
  assert.match(oriented, /Your reply to turn 0001 \(complete\) was accepted\./);
  // The message is this turn's alone; the next build does not repeat it.
  const third = (await engine.buildRequest()).request;
  assert.equal(item(third, "operator:"), undefined);
  // A changed task is said to be changed.
  await engine.setTask("Rename it differently");
  const fourth = (await engine.buildRequest()).request;
  assert.match(item(fourth, "session:")!.content, /task changed with this message/);
  await assert.rejects(engine.buildRequest({ message: "x".repeat(8001) }), /limited to 8000/);
});

test("the session note says whether the last reply's patch was applied", async () => {
  const { engine } = await fixture({ "a.txt": "a\n" });
  await engine.setTask("t");
  await engine.addSelection({ path: "a.txt" });
  const first = (await engine.buildRequest()).request;
  const edit = [
    { type: "edit", path: "a.txt", summary: "s", edits: [{ find: "a", replace: "b" }] },
  ] as ResponseAction[];
  await engine.receive(frame(reply(first, edit)));
  const unapplied = (await engine.buildRequest()).request;
  assert.match(item(unapplied, "session:")!.content, /changes to a\.txt have not been applied/);
  await engine.receive(frame(reply(unapplied, [{ type: "note", text: "n" }])));
  // Re-answer with a patch to apply, from a fresh turn.
  const third = (await engine.buildRequest()).request;
  await engine.receive(frame(reply(third, edit)));
  await engine.apply();
  const applied = (await engine.buildRequest()).request;
  assert.match(
    item(applied, "session:")!.content,
    /changes to a\.txt were applied to the worktree/,
  );
});

test("a build refuses to send anything but what its confirmation previewed", async () => {
  const { engine, root } = await fixture({ "a.txt": "a\n" });
  await engine.setTask("t");
  await engine.addSelection({ path: "a.txt" });
  const preview = await engine.previewRequest({ message: "m" });
  // A file changing between the dialog and the click changes the bytes that would leave.
  await writeFile(join(root, "a.txt"), "changed\n");
  await assert.rejects(
    engine.buildRequest({ message: "m" }, preview.requestDigest),
    /changed after you confirmed/,
  );
  assert.equal(engine.state.nextTurn, 1, "a refused build allocates nothing");
  assert.deepEqual(engine.state.selections, [{ path: "a.txt" }], "and consumes nothing");
  const fresh = await engine.previewRequest({ message: "m" });
  const built = await engine.buildRequest({ message: "m" }, fresh.requestDigest);
  assert.equal(built.request.requestDigest, fresh.requestDigest);
});

test("pasting an accepted reply again is a no-op, not a refusal the model is told about", async () => {
  const { engine, store } = await fixture({ "a.txt": "a\n" });
  await engine.setTask("t");
  const first = (await engine.buildRequest()).request;
  const bytes = frame(reply(first, [{ type: "note", text: "n" }]));
  await engine.receive(bytes);
  await assert.rejects(engine.receive(bytes), (e) => e instanceof AlreadyAccepted);
  assert.equal(engine.state.lastRejection, undefined);
  const events = await store.readEvents(engine.state.sessionId);
  // The second paste still leaves its receipt; it is recorded as a duplicate, not a rejection.
  assert.equal(events.filter((e) => e.type === "candidate_received").length, 2);
  assert.equal(events.filter((e) => e.type === "candidate_duplicate").length, 1);
  assert.equal(events.filter((e) => e.type === "response_rejected").length, 0);
});

test("an operator's own coordinates for a file ask are disclosed to the model", async () => {
  const { engine } = await fixture({ "a.txt": "1\n2\n3\n4\n" });
  await engine.setTask("t");
  const first = (await engine.buildRequest()).request;
  await engine.receive(ask(first, [{ ask: "file", path: "a.txt", start: 1, end: 2, reason: "r" }]));
  await engine.grantAsk("0001.0.0", { path: "a.txt", start: 3, end: 4 });
  const second = (await engine.buildRequest()).request;
  assert.match(
    item(second, "ask-fitted:")!.content,
    /asked for a\.txt:1-2\. The operator attached a\.txt:3-4 instead/,
  );
});

test("re-checking a patch keeps what acceptance recorded about it", async () => {
  const { engine } = await fixture({ "a.txt": "a\n" });
  await engine.setTask("t");
  const first = (await engine.buildRequest()).request;
  await engine.receive(
    frame(reply(first, [{ type: "write", path: "new.txt", summary: "s", content: "x\n" }])),
  );
  assert.deepEqual(engine.state.patchReview?.created, ["new.txt"]);
  await engine.check();
  assert.deepEqual(engine.state.patchReview?.created, ["new.txt"]);
  assert.equal(await engine.reviewIsCurrent(), true);
});

test("git-failure advice speaks the edit protocol, not the retired diff one", async () => {
  const { gitRejection } = await import("../packages/core/src/rejection.js");
  const missing = gitRejection(1, "error: src/x.ts: No such file or directory").issues[0]!;
  assert.match(missing.suggestions.join("\n"), /write action/);
  assert.doesNotMatch(missing.suggestions.join("\n"), /authorizes no file creation/);
  const failed = gitRejection(1, "error: patch failed: src/x.ts:12").issues[0]!;
  assert.doesNotMatch(failed.suggestions.join("\n"), /hunk header/i);
});
