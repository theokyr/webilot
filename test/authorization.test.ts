import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { diff, fixture, frame, reply } from "./helpers.js";
import type { ProcessResult, RepositoryPort } from "../packages/core/src/ports.js";
import { gitRepository } from "../packages/infra/src/git-repository.js";

test("selection is recorded by the selection path, never the parsed display label", async () => {
  // A colon is legal in a POSIX filename, so "notes:draft.txt" splits into a real
  // sibling file. What counts as selected must never be recovered from a display label.
  const { root, store, engine } = await fixture({
    "notes:draft.txt": "selected\n",
    notes: "never selected\n",
  });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "notes:draft.txt" });
    const { request } = await engine.buildRequest();
    assert.deepEqual(request.constraints.allowedPaths, ["notes:draft.txt"]);
    // A change to a path nobody selected is allowed, but flagged for review, never silent.
    const received = await engine.receive(
      frame(
        reply(request, [
          { type: "patch", summary: "p", unifiedDiff: diff("notes", "never selected", "PWNED") },
        ]),
      ),
    );
    assert.deepEqual(engine.state.patchReview?.unselected, ["notes"]);
    assert.ok(
      received.warnings.some((w) => w.includes("notes") && w.includes("no source selection")),
    );
    // Nothing reaches the worktree without the explicit apply.
    assert.equal(await readFile(join(root, "notes"), "utf8"), "never selected\n");
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("a selected skill does not count as selecting its own file", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n" });
  try {
    const skill = join(root, ".github", "skills", "Testing");
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "rules\n");
    await engine.setTask("t");
    await engine.addSkill("testing");
    await engine.addSelection({ path: "a.txt" });
    const { request } = await engine.buildRequest();
    assert.deepEqual(request.constraints.allowedPaths, ["a.txt"]);
    await engine.receive(
      frame(
        reply(request, [
          {
            type: "patch",
            summary: "p",
            unifiedDiff: diff(".github/skills/Testing/SKILL.md", "rules", "owned"),
          },
        ]),
      ),
    );
    assert.deepEqual(engine.state.patchReview?.unselected, [".github/skills/Testing/SKILL.md"]);
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("repeated selections of one file authorize that path exactly once", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "one\ntwo\nthree\n" });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt", start: 1, end: 1 });
    await engine.addSelection({ path: "a.txt", start: 3, end: null });
    await assert.rejects(
      engine.addSelection({ path: "a.txt", start: 1, end: 1 }),
      /already selected/,
    );
    const { request } = await engine.buildRequest();
    assert.deepEqual(request.constraints.allowedPaths, ["a.txt"]);
    assert.deepEqual(
      request.context.filter((item) => item.kind === "source").map((item) => item.label),
      ["a.txt:1", "a.txt:3-"],
    );
    // Building consumed the staged selections: the persisted request, not the staging area,
    // now carries the authorization.
    assert.deepEqual((await store.load(engine.state.sessionId)).selections, []);
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("patch actions are combined in order, each read on its own", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n", "b.txt": "old\n" });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    await engine.addSelection({ path: "b.txt" });
    const { request } = await engine.buildRequest();
    const complete = [
      { type: "patch" as const, summary: "a", unifiedDiff: diff("a.txt", "old", "new") },
      { type: "patch" as const, summary: "b", unifiedDiff: diff("b.txt", "old", "new") },
    ];
    // Each action is read separately, so a segment that lost its final newline can no longer
    // fuse onto the next one's header; the harness renders the combined diff itself.
    await engine.receive(
      frame(
        reply(request, [
          { ...complete[0]!, unifiedDiff: complete[0]!.unifiedDiff.slice(0, -1) },
          complete[1]!,
        ]),
      ),
    );
    assert.deepEqual(engine.state.patchReview?.paths, ["a.txt", "b.txt"]);
    assert.equal(engine.state.patchReview?.additions, 2);
    await engine.apply();
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "new\n");
    assert.equal(await readFile(join(root, "b.txt"), "utf8"), "new\n");
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("more distinct files than maxFiles are rejected", async () => {
  const { root, store, engine } = await fixture(
    { "a.txt": "old\n", "b.txt": "old\n" },
    {
      maxFiles: 1,
    },
  );
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    await engine.addSelection({ path: "b.txt" });
    const { request } = await engine.buildRequest();
    await assert.rejects(
      engine.receive(
        frame(
          reply(request, [
            { type: "patch", summary: "a", unifiedDiff: diff("a.txt", "old", "new") },
            { type: "patch", summary: "b", unifiedDiff: diff("b.txt", "old", "new") },
          ]),
        ),
      ),
      /limit is 1/,
    );
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("a response beyond maxOutputTokens is accepted, warned about, and evented", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n" }, { maxOutputTokens: 40 });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    const { request } = await engine.buildRequest();
    // The inference tokens are already spent when these bytes arrive, so an overrun is reported
    // rather than refused: discarding a complete, valid chain would cost a turn and protect
    // nothing. The stated budget stays in the request as the size the model was asked to aim for.
    const result = await engine.receive(
      frame(reply(request, [{ type: "note", text: "word ".repeat(200) }])),
    );
    assert.equal(result.turnId, request.turnId);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0]!, /against the 40 this turn asked for/);
    assert.equal(engine.state.activeResponse?.turnId, request.turnId);
    assert.equal(engine.state.activeRequest?.turnId, request.turnId);
    // Accepted means resolved: the turn closes rather than staying open for a shorter rewrite.
    assert.deepEqual(engine.turns(), []);
    assert.equal(engine.state.lastRejection, undefined);
    const events = await readFile(join(store.dir(engine.state.sessionId), "events.jsonl"), "utf8");
    assert.match(events, /"type":"response_over_budget"/);
    assert.match(events, /"maxOutputTokens":40/);
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("apply refuses when an affected file changed after the check", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n" });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    const { request } = await engine.buildRequest();
    await engine.receive(
      frame(
        reply(request, [{ type: "patch", summary: "p", unifiedDiff: diff("a.txt", "old", "new") }]),
      ),
    );
    await writeFile(join(root, "a.txt"), "changed underneath\n");
    await assert.rejects(engine.apply(), /changed after it was checked/);
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "changed underneath\n");
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("fingerprints are recorded before the Git check runs", async () => {
  const calls: string[] = [];
  const recording: RepositoryPort = {
    ...gitRepository,
    async checkPatch(...args): Promise<ProcessResult> {
      calls.push("check");
      return gitRepository.checkPatch(...args);
    },
    async fingerprintPaths(...args) {
      calls.push("fingerprint");
      return gitRepository.fingerprintPaths(...args);
    },
  };
  // The recorder is injected into the fixture's own engine: a second Engine over this store
  // would create a session while the first lock is still held, which the store refuses.
  const { root, store, engine } = await fixture({ "a.txt": "old\n" }, {}, recording);
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    const { request } = await engine.buildRequest();
    await engine.receive(
      frame(
        reply(request, [{ type: "patch", summary: "p", unifiedDiff: diff("a.txt", "old", "new") }]),
      ),
    );
    assert.deepEqual(calls, ["fingerprint", "check"]);
    calls.length = 0;
    await engine.check();
    assert.deepEqual(calls, ["fingerprint", "check"]);
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("an armed handoff never makes a path it names count as selected", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n", "b.txt": "old\n" });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "b.txt" });
    const first = (await engine.buildRequest()).request;
    await engine.receive(
      frame(
        reply(first, [{ type: "patch", summary: "p", unifiedDiff: diff("b.txt", "old", "new") }]),
      ),
    );
    await engine.apply();
    // b.txt was consumed by the first build; only a.txt is staged for the handoff turn.
    await engine.addSelection({ path: "a.txt" });
    await engine.armHandoff(true);
    const { request } = await engine.buildRequest();
    // The handoff carries b.txt into a chat that never selected it, as prior-session memory.
    const handoff = request.context.find((item) => item.label.startsWith("handoff:"));
    assert.equal(handoff?.kind, "evidence");
    assert.match(handoff!.content, /Files patched: b\.txt/);
    // Evidence selects nothing; only the selected source item does, so b.txt is flagged.
    assert.deepEqual(request.constraints.allowedPaths, ["a.txt"]);
    await engine.receive(
      frame(
        reply(request, [
          { type: "patch", summary: "p", unifiedDiff: diff("b.txt", "new", "owned") },
        ]),
      ),
    );
    assert.deepEqual(engine.state.patchReview?.unselected, ["b.txt"]);
    assert.equal(await readFile(join(root, "b.txt"), "utf8"), "new\n");
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("turn identifiers pass 9999 without wrapping or losing padding", async () => {
  const { root, store, engine } = await fixture({ "a.txt": "old\n" });
  try {
    await engine.setTask("t");
    await engine.addSelection({ path: "a.txt" });
    engine.state.nextTurn = 9999;
    assert.equal((await engine.buildRequest()).request.turnId, "9999");
    assert.equal((await engine.buildRequest()).request.turnId, "10000");
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("an unknown template is refused, including inherited object keys", async () => {
  const { root, store, engine } = await fixture();
  try {
    for (const value of ["constructor", "toString", "__proto__", "bogus"])
      await assert.rejects(engine.setTemplate(value as never), /Unknown template/);
    assert.equal(engine.state.template, "implement");
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});
