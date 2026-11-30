import test from "node:test";
import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fixture, frame, reply } from "./helpers.js";
import { ProtocolRejection } from "../packages/core/src/rejection.js";
import { rejectionSchema } from "../packages/domain/src/rejection.js";
import type { SessionEvent } from "../packages/domain/src/session.js";

const codes = (error: unknown): string[] =>
  error instanceof ProtocolRejection ? error.issues.map((issue) => issue.code) : [];

async function refuse(engine: { receive(raw: string): Promise<unknown> }, raw: string) {
  try {
    await engine.receive(raw);
  } catch (e) {
    return e as ProtocolRejection;
  }
  throw new Error("The candidate was accepted");
}

test("a policy refusal names its code, its facts, and the correction it is sure of", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n", "b.txt": "old\n" });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    const { request } = await engine.buildRequest();
    const rejected = await refuse(
      engine,
      frame(
        reply(request, [
          { type: "edit", path: "b.txt", summary: "p", edits: [{ find: "new", replace: "x" }] },
        ]),
      ),
    );

    assert.equal(rejected.stage, "policy");
    assert.deepEqual(codes(rejected), ["edit.not_found"]);
    assert.deepEqual(rejected.issues[0]!.detail, { path: "b.txt", action: 0, edit: 0 });
    assert.match(rejected.issues[0]!.suggestions[0]!, /Copy find text verbatim/);
    assert.match(rejected.message, /Find text does not occur in b\.txt/);

    // The turn stays open and retryable, and the stored diagnostic describes it.
    assert.deepEqual(
      engine.turns().map((t) => t.turnId),
      [request.turnId],
    );
    const stored = engine.state.lastRejection;
    assert.equal(stored?.turnId, request.turnId);
    assert.equal(stored?.envelope.turnId, request.turnId);
    assert.equal(stored?.envelope.requestDigest, request.requestDigest);

    // The notice is a real webilot/1 envelope, and it is the persisted one rather than a rebuild.
    const notice = await engine.copyRejection();
    assert.deepEqual(rejectionSchema.parse(JSON.parse(notice.json)), stored!.envelope);
    assert.equal(
      notice.json,
      JSON.stringify(
        JSON.parse(
          await readFile(
            join(store.dir(engine.state.sessionId), "turns", `${request.turnId}_rejection.json`),
            "utf8",
          ),
        ),
      ),
    );
    assert.match(notice.envelope.retry, new RegExp(`Turn ${request.turnId} is still open`));

    const events = await store.readEvents(engine.state.sessionId);
    const refusal = events.filter((e: SessionEvent) => e.type === "response_rejected").at(-1);
    assert.equal(refusal?.stage, "policy");
    assert.deepEqual(refusal?.codes, ["edit.not_found"]);
    assert.equal(
      events.some((e: SessionEvent) => e.type === "rejection_disclosed"),
      true,
    );
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("a refusal rides into the next request as evidence and is dropped once the turn resolves", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n", "b.txt": "old\n" });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    const first = (await engine.buildRequest()).request;
    await refuse(
      engine,
      frame(
        reply(first, [
          { type: "edit", path: "b.txt", summary: "p", edits: [{ find: "new", replace: "x" }] },
        ]),
      ),
    );

    // The first build consumed a.txt; the refusal must ride regardless of what is re-staged.
    await engine.addSelection({ path: "a.txt" });
    const next = (await engine.buildRequest()).request;
    const carried = next.context.find((item) => item.label === `rejection:${first.turnId}`);
    assert.equal(carried?.kind, "evidence");
    assert.match(carried!.content, /edit\.not_found/);
    // The model is pointed at the turn being built, not back at the refused one.
    assert.match(
      carried!.content,
      new RegExp(`answer it with turnId ${next.turnId}, not ${first.turnId}`),
    );
    // Evidence never authorizes: the carried refusal names b.txt and must not widen the turn.
    assert.deepEqual(next.constraints.allowedPaths, ["a.txt"]);
    assert.equal(engine.state.lastRejection?.carriedIn, next.turnId);
    // Reported once: a further build does not repeat it while the turn is still open.
    const repeat = (await engine.buildRequest()).request;
    assert.equal(
      repeat.context.some((item) => item.label.startsWith("rejection:")),
      false,
    );

    await engine.receive(frame(reply(first, [{ type: "note", text: "n" }])));
    assert.equal(engine.state.lastRejection, undefined);
    const third = (await engine.buildRequest()).request;
    assert.equal(
      third.context.some((item) => item.label.startsWith("rejection:")),
      false,
    );
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("binding refusals quote the exact identity the harness is holding", async () => {
  const { root, store, engine } = await fixture();
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    const { request } = await engine.buildRequest();

    const wrongDigest = await refuse(
      engine,
      frame(reply(request, [], { requestDigest: "f".repeat(64) })),
    );
    assert.deepEqual(codes(wrongDigest), ["binding.digest_mismatch"]);
    assert.equal(
      wrongDigest.issues[0]!.suggestions[0]!.includes(request.requestDigest),
      true,
      "the suggestion hands back the digest the harness recorded",
    );

    const wrongTurn = await refuse(engine, frame(reply(request, [], { turnId: "0009" })));
    assert.deepEqual(codes(wrongTurn), ["binding.turn_not_open"]);
    assert.match(wrongTurn.issues[0]!.suggestions[0]!, /Copy turnId exactly: 0001/);

    const wrongSession = await refuse(
      engine,
      frame(reply(request, [], { sessionId: "0".repeat(32) })),
    );
    assert.deepEqual(codes(wrongSession), ["binding.session_mismatch"]);

    // None of it advanced anything, and an unbound candidate is not an attempt at this turn.
    assert.deepEqual(
      engine.turns().map((t) => [t.turnId, t.attempts]),
      [[request.turnId, 0]],
    );
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("frame, JSON, and schema refusals are classified rather than guessed from prose", async () => {
  const { root, store, engine } = await fixture();
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    const { request } = await engine.buildRequest();

    const prose = await refuse(engine, "Sure! Here is the patch.\n```json\n{}\n```");
    assert.equal(prose.stage, "frame");
    assert.deepEqual(codes(prose), ["frame.fence_not_exact"]);

    const cut = await refuse(engine, '{"protocol":"webilot/1","kind":"response"');
    assert.deepEqual(codes(cut), ["frame.truncated"]);
    assert.match(cut.issues[0]!.suggestions[1]!, /status to partial/);

    const broken = await refuse(engine, `{"protocol":"webilot/1",}`);
    assert.equal(broken.stage, "json");
    assert.deepEqual(codes(broken), ["json.parse_failed"]);

    const unknown = await refuse(engine, frame(reply(request, [], { mood: "chatty" })));
    assert.equal(unknown.stage, "schema");
    assert.deepEqual(codes(unknown), ["schema.unknown_field"]);
    assert.match(unknown.issues[0]!.suggestions[0]!, /Remove `mood`/);

    const bad = await refuse(
      engine,
      frame(reply(request, [], { status: "needs_context", continuation: null })),
    );
    assert.deepEqual(codes(bad), ["schema.invalid_combination"]);
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("a response may address the operator, and a note carries exactly one spelling of its body", async () => {
  const { root, store, engine } = await fixture();
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    const { request } = await engine.buildRequest();

    const accepted = await engine.receive(
      frame(
        reply(request, [{ type: "note", message: "The second hunk needs the test file." }], {
          status: "needs_context",
          message: "Which of the two callers should keep the old behavior?",
          actions: [
            { type: "note", message: "The second hunk needs the test file." },
            {
              type: "request_context",
              requests: [{ ask: "file", path: "a.txt", reason: "the caller body" }],
            },
          ],
        }),
      ),
    );
    assert.equal(
      accepted.response.message,
      "Which of the two callers should keep the old behavior?",
    );
    const note = accepted.response.actions[0]!;
    assert.equal(note.type === "note" && note.message, "The second hunk needs the test file.");

    const second = (await engine.buildRequest()).request;
    const both = await refuse(
      engine,
      frame(reply(second, [{ type: "note", text: "a", message: "b" }])),
    );
    assert.deepEqual(codes(both), ["schema.invalid_combination"]);
    const neither = await refuse(engine, frame(reply(second, [{ type: "note" } as never])));
    assert.deepEqual(codes(neither), ["schema.invalid_combination"]);
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});
