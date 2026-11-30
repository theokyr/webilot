import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { diff, fixture, frame, reply } from "./helpers.js";
import { Engine } from "../packages/core/src/engine.js";
import { fileContext } from "../packages/infra/src/file-context.js";
import { gitRepository } from "../packages/infra/src/git-repository.js";
import type { RequestEnvelope } from "../packages/domain/src/protocol.js";
import { DEFAULT_SYSTEM_PROMPT } from "../packages/core/src/templates.js";

const ids = (engine: Engine): string[] => engine.turns().map((t) => t.turnId);

test("the thin system prompt is editable, optional, digest-bound, and non-authorizing", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n" });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    const first = (await engine.buildRequest()).request;
    assert.equal(
      first.context.find((item) => item.label === "system:operator")?.content,
      DEFAULT_SYSTEM_PROMPT,
    );
    assert.deepEqual(first.constraints.allowedPaths, ["a.txt"]);

    await engine.setSystemPrompt("  Keep hunks exact.  ");
    assert.deepEqual(ids(engine), [first.turnId]);
    await engine.addSelection({ path: "a.txt" });
    const edited = (await engine.buildRequest()).request;
    assert.equal(
      edited.context.find((item) => item.label === "system:operator")?.content,
      "Keep hunks exact.",
    );
    assert.notEqual(edited.requestDigest, first.requestDigest);
    assert.deepEqual(edited.constraints.allowedPaths, ["a.txt"]);

    await engine.setSystemPrompt("");
    const disabled = (await engine.buildRequest()).request;
    assert.equal(
      disabled.context.some((item) => item.label === "system:operator"),
      false,
    );
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("re-copying a built request allocates nothing and re-proves its digest", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n" });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    const { request, json } = await engine.buildRequest();
    assert.equal(json, JSON.stringify(request));
    assert.equal(
      await readFile(
        join(store.dir(engine.state.sessionId), "turns", `${request.turnId}_request.json`),
        "utf8",
      ),
      json,
    );
    const copy = await engine.copyRequest();
    assert.equal(copy.json, json);
    assert.equal(copy.turnId, request.turnId);
    assert.equal(copy.requestDigest, request.requestDigest);
    assert.equal(engine.state.nextTurn, 2);
    assert.deepEqual(ids(engine), [request.turnId]);
    const events = await readFile(join(store.dir(engine.state.sessionId), "events.jsonl"), "utf8");
    assert.match(events, /"type":"request_disclosed"/);
    // The digest is recomputed from the persisted bytes, not trusted from them: widening
    // allowedPaths in the artifact would otherwise hand the next reply a forged authorization.
    const forged = JSON.parse(json) as RequestEnvelope;
    forged.constraints.allowedPaths.push("b.txt");
    await store.artifact(
      engine.state.sessionId,
      `${request.turnId}_request.json`,
      JSON.stringify(forged),
    );
    await assert.rejects(engine.copyRequest(request.turnId), /does not match its recorded digest/);
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("a stale open turn is judged by its own request, not the newest one", async () => {
  const { root, store, engine } = await fixture(
    { "a.txt": "old\n", "b.txt": "old\n", "c.txt": "old\n" },
    { maxFiles: 1 },
  );
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    await engine.addSelection({ path: "b.txt" });
    const stale = (await engine.buildRequest()).request;
    assert.deepEqual(stale.constraints.allowedPaths, ["a.txt", "b.txt"]);
    // A second engine over the same session is the only way the two open turns can differ in
    // maxFiles, which is a process-level option rather than a session field.
    await store.release();
    const later = new Engine(root, store, gitRepository, fileContext, {
      maxOutputTokens: 1000,
      maxFiles: 5,
    });
    await later.open(engine.state.sessionId);
    // The first build consumed its selections; the newest turn stages its own set.
    await later.addSelection({ path: "b.txt" });
    await later.addSelection({ path: "c.txt" });
    const newest = (await later.buildRequest()).request;
    // a.txt's bytes are not resent, but the chat holds them, so it stays editable.
    assert.deepEqual(newest.constraints.allowedPaths, ["b.txt", "c.txt", "a.txt"]);
    assert.deepEqual(ids(later), [stale.turnId, newest.turnId]);
    // Two files sit inside the newest turn's limit of five; only the stale turn's own limit
    // of one refuses them, so this message can come from nowhere else.
    await assert.rejects(
      later.receive(
        frame(
          reply(stale, [
            { type: "patch", summary: "a", unifiedDiff: diff("a.txt", "old", "new") },
            { type: "patch", summary: "b", unifiedDiff: diff("b.txt", "old", "new") },
          ]),
        ),
      ),
      /limit is 1/,
    );
    // The stale reply is judged by the stale turn's own request.
    const accepted = await later.receive(
      frame(
        reply(stale, [{ type: "patch", summary: "a", unifiedDiff: diff("a.txt", "old", "new") }]),
      ),
    );
    assert.equal(accepted.turnId, stale.turnId);
    assert.equal(accepted.resolvedStale, true);
    assert.deepEqual(later.state.patchReview?.paths, ["a.txt"]);
    assert.deepEqual(ids(later), [newest.turnId]);
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("a discarded turn's reply is rejected and the error names the still-open turns", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n" });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    const discarded = (await engine.buildRequest()).request;
    const kept = (await engine.buildRequest()).request;
    await engine.discardTurn(discarded.turnId, "pasted into the wrong chat");
    await assert.rejects(
      engine.receive(frame(reply(discarded, [{ type: "note", text: "late" }]))),
      new RegExp(`open turns are ${kept.turnId}$`),
    );
    assert.deepEqual(ids(engine), [kept.turnId]);
    // A consumed identifier is never reused, so the discard cannot be confused with a rebuild.
    assert.equal((await engine.buildRequest()).turnId, "0003");
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("a candidate that binds to nothing still leaves an inbox artifact and a receipt", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n" });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    // Schema-valid and well-framed, but no turn was ever built: the old code threw before
    // writing anything, so the attempt left no trace at all.
    const orphan = frame({
      protocol: "webilot/1",
      kind: "response",
      sessionId: engine.state.sessionId,
      turnId: "0001",
      requestDigest: "0".repeat(64),
      status: "complete",
      summary: "s",
      actions: [{ type: "note", text: "n" }],
      continuation: null,
    });
    await assert.rejects(engine.receive(orphan), /no turns are open/);
    const dir = store.dir(engine.state.sessionId);
    const files = await readdir(join(dir, "inbox"));
    assert.deepEqual(
      await Promise.all(files.map((name) => readFile(join(dir, "inbox", name), "utf8"))),
      [orphan],
    );
    const events = await readFile(join(dir, "events.jsonl"), "utf8");
    assert.match(events, /"type":"candidate_received"/);
    assert.match(events, /"type":"response_rejected"/);
    assert.equal(engine.state.nextTurn, 1);
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("exceeding maxOpenTurns expires the oldest turn loudly, never silently", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n" }, { maxOpenTurns: 2 });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    const expired = (await engine.buildRequest()).request;
    assert.deepEqual((await engine.buildRequest()).warnings, []);
    const third = await engine.buildRequest();
    assert.match(third.warnings.join("\n"), /Expired open turn 0001: no more than 2/);
    assert.deepEqual(ids(engine), ["0002", "0003"]);
    const events = await readFile(join(store.dir(engine.state.sessionId), "events.jsonl"), "utf8");
    assert.match(events, /"type":"turn_expired","turnId":"0001"/);
    await assert.rejects(
      engine.receive(frame(reply(expired, [{ type: "note", text: "late" }]))),
      /open turns are 0002, 0003/,
    );
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});
