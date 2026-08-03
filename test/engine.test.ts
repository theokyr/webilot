import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Engine } from "../packages/core/src/engine.js";
import { fileContext } from "../packages/infra/src/file-context.js";
import { gitRepository } from "../packages/infra/src/git-repository.js";
import { SessionStore } from "../packages/infra/src/session-store.js";

test("engine binds, checks, persists, and explicitly applies a patch", async () => {
  const root = await mkdtemp(join(tmpdir(), "webilot-engine-"));
  const run = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  };
  const store = new SessionStore(root, join(root, ".webilot-home"));
  try {
    run("init", "-q");
    run("config", "user.email", "test@example.invalid");
    run("config", "user.name", "Test");
    await writeFile(join(root, "a.txt"), "old\n");
    run("add", "a.txt");
    run("commit", "-qm", "initial");
    const engine = new Engine(root, store, gitRepository, fileContext, { maxOutputTokens: 1000 });
    await engine.open();
    await engine.setTask("Change old to new");
    await engine.addSelection({ path: "a.txt" });
    const { request } = await engine.buildRequest();
    const response = {
      protocol: "webilot/1",
      kind: "response",
      sessionId: request.sessionId,
      turnId: request.turnId,
      requestDigest: request.requestDigest,
      status: "complete",
      summary: "Changed text",
      actions: [
        {
          type: "patch",
          summary: "Update text",
          unifiedDiff:
            "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n",
        },
      ],
      continuation: null,
    };
    await assert.rejects(
      engine.receive(`\`\`\`json\n${JSON.stringify({ ...response, turnId: "9999" })}\n\`\`\``),
      /identity/,
    );
    // The rejection consumed no turn: the same identity is still open and still answerable.
    assert.deepEqual(
      engine.turns().map((t) => t.turnId),
      [request.turnId],
    );
    await engine.receive(`\`\`\`json\n${JSON.stringify(response)}\n\`\`\``);
    assert.equal(engine.state.activeRequest?.turnId, request.turnId);
    assert.deepEqual(engine.turns(), []);
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "old\n");
    await engine.apply();
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "new\n");
    const events = await readFile(join(store.dir(engine.state.sessionId), "events.jsonl"), "utf8");
    assert.match(events, /response_rejected/);
    assert.match(events, /patch_applied/);
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("the default output budget fits a long-form web-chat reply", () => {
  // The old 4000 refused ordinary answers on arrival. It is asserted rather than left implicit
  // because nothing else in the harness would notice the number drifting back down.
  const store = new SessionStore("/repo", "/repo/.webilot-home");
  const engine = new Engine("/repo", store, gitRepository, fileContext);
  assert.equal(engine.maxOutputTokens, 16000);
  assert.equal(
    new Engine("/repo", store, gitRepository, fileContext, { maxOutputTokens: 40 }).maxOutputTokens,
    40,
  );
});
