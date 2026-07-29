import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../packages/infra/src/session-store.js";
import { existsSync } from "node:fs";
import { DEFAULT_SYSTEM_PROMPT } from "../packages/core/src/templates.js";
test("event chain and projection verify, tampering fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "webilot-test-"));
  const store = new SessionStore(root);
  try {
    const state = await store.create("one");
    await store.commit(state, { type: "task_changed" });
    await store.release();
    assert.equal((await store.load(state.sessionId)).name, "one");
    const path = join(store.dir(state.sessionId), "events.jsonl");
    const events = (await readFile(path, "utf8")).replace('"task_changed"', '"tampered"');
    await writeFile(path, events);
    await assert.rejects(store.load(state.sessionId), /chain/);
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("a projection predating skill support loads with no skills selected", async () => {
  const root = await mkdtemp(join(tmpdir(), "webilot-test-"));
  const store = new SessionStore(root);
  try {
    const state = await store.create("legacy");
    await store.release();
    const path = join(store.dir(state.sessionId), "state.json");
    const legacy = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    delete legacy.selectedSkills;
    await writeFile(path, JSON.stringify(legacy, null, 2));
    assert.deepEqual((await store.load(state.sessionId)).selectedSkills, []);
    // A field present in an unsupported shape is still malformed.
    await writeFile(path, JSON.stringify({ ...legacy, selectedSkills: "testing" }, null, 2));
    await assert.rejects(store.load(state.sessionId), /Malformed session projection/);
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("a projection predating system prompts loads the thin default and rejects malformed data", async () => {
  const root = await mkdtemp(join(tmpdir(), "webilot-test-"));
  const store = new SessionStore(root);
  try {
    const state = await store.create("legacy");
    await store.release();
    const path = join(store.dir(state.sessionId), "state.json");
    const legacy = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    delete legacy.systemPrompt;
    await writeFile(path, JSON.stringify(legacy, null, 2));
    assert.equal((await store.load(state.sessionId)).systemPrompt, DEFAULT_SYSTEM_PROMPT);
    await writeFile(path, JSON.stringify({ ...legacy, systemPrompt: 42 }, null, 2));
    await assert.rejects(store.load(state.sessionId), /Malformed session projection/);
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("a projection predating open turns loads with the documented defaults", async () => {
  const root = await mkdtemp(join(tmpdir(), "webilot-test-"));
  const store = new SessionStore(root);
  try {
    const state = await store.create("legacy");
    await store.release();
    const path = join(store.dir(state.sessionId), "state.json");
    const legacy = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    for (const field of ["openTurns", "askLedger", "compactions", "chatEpoch", "epochStartTurn"])
      delete legacy[field];
    // The single outstanding request such a projection could record.
    legacy.activeRequest = { turnId: "0007", requestDigest: "d".repeat(64) };
    await writeFile(path, JSON.stringify(legacy, null, 2));
    const loaded = await store.load(state.sessionId);
    assert.deepEqual(loaded.openTurns, [
      {
        turnId: "0007",
        requestDigest: "d".repeat(64),
        builtAt: loaded.updatedAt,
        attempts: 0,
      },
    ]);
    assert.deepEqual([loaded.askLedger, loaded.compactions], [[], []]);
    assert.deepEqual([loaded.chatEpoch, loaded.epochStartTurn], [1, "0001"]);
    // Migrating away information is not the same as defaulting a missing field: a field
    // present in an unsupported shape stays malformed rather than being replaced.
    for (const [field, value] of [
      ["openTurns", {}],
      ["chatEpoch", "2"],
    ] as const) {
      await writeFile(path, JSON.stringify({ ...legacy, [field]: value }, null, 2));
      await assert.rejects(store.load(state.sessionId), /Malformed session projection/);
    }
  } finally {
    await store.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("a live single-writer lock is diagnosable and never stolen", async () => {
  const root = await mkdtemp(join(tmpdir(), "webilot-test-"));
  const store = new SessionStore(root);
  const other = new SessionStore(root);
  try {
    const state = await store.create("locked");
    await assert.rejects(other.acquire(state.sessionId), /Session is locked by .*"pid"/);
    await store.release();
    await other.acquire(state.sessionId);
    // A synchronous release covers exit paths that cannot await.
    other.releaseSync();
    assert.equal(existsSync(join(store.dir(state.sessionId), "writer.lock")), false);
    await store.acquire(state.sessionId);
  } finally {
    await store.release();
    await other.release();
    await rm(root, { recursive: true, force: true });
  }
});
