import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatService } from "../packages/app/src/chat.js";
import type { CommandResult } from "../packages/app/src/contract.js";

async function service(
  files: Record<string, string> = { "a.txt": "old\n" },
): Promise<{ chat: ChatService; root: string; done: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "webilot-chat-"));
  const home = await mkdtemp(join(tmpdir(), "webilot-chat-home-"));
  const git = (...args: string[]): void => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);
  git("add", "-A");
  git("commit", "-qm", "initial");
  const chat = new ChatService("repo", root, { home, maxOutputTokens: 1000 });
  await chat.start();
  return {
    chat,
    root,
    done: async () => {
      await chat.close();
      await rm(root, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    },
  };
}

/** Sends `text`, confirming with the token the dialog carried, and returns the built request. */
async function send(chat: ChatService, text: string): Promise<{ turnId: string }> {
  const asked = await chat.command({ type: "send", text });
  assert.ok(asked.ok && asked.confirm?.token, JSON.stringify(asked));
  const sent = await chat.command({
    type: "send",
    text,
    confirmed: true,
    token: asked.confirm.token,
  });
  assert.ok(sent.ok && sent.copy, JSON.stringify(sent));
  return JSON.parse(sent.copy) as { turnId: string };
}

const response = (turnId: string, actions: object[], status = "complete"): string =>
  JSON.stringify({
    protocol: "webilot/1",
    kind: "response",
    turnId,
    status,
    summary: "s",
    actions,
    continuation: null,
  });
const editReply = (turnId: string, find: string, replace: string): string =>
  response(turnId, [{ type: "edit", path: "a.txt", summary: "s", edits: [{ find, replace }] }]);
const asks = (turnId: string, requests: object[]): string =>
  response(turnId, [{ type: "request_context", requests }], "needs_context");

test("the first message sets the task; later ones follow up without replacing it", async () => {
  const { chat, done } = await service();
  try {
    await send(chat, "Change old to new");
    const state = await chat.state();
    assert.equal(state.task, "Change old to new");
    const follow = await send(chat, "Also keep the newline");
    const after = await chat.state();
    assert.equal(after.task, "Change old to new");
    const card = after.transcript.find((turn) => turn.turnId === follow.turnId)!.operator!;
    assert.equal(card.message, "Also keep the newline");
    assert.equal(card.taskChanged, false);
    // The task is changed on purpose, with its own command.
    assert.equal((await chat.command({ type: "setTask", text: "Something else" })).ok, true);
    assert.equal((await chat.state()).task, "Something else");
    assert.equal((await chat.command({ type: "setTask", text: "  " })).ok, false);
  } finally {
    await done();
  }
});

test("a cancelled send changes nothing, and the confirmed one sends only what was shown", async () => {
  const { chat, root, done } = await service();
  try {
    const first = await send(chat, "Change old to new");
    await chat.command({ type: "accept", raw: editReply(first.turnId, "old", "new") });
    // The dialog is opened and abandoned: the accepted patch and the task survive it.
    const asked = await chat.command({ type: "send", text: "a follow-up I cancel" });
    assert.ok(asked.ok && asked.confirm);
    assert.match(asked.confirm.detail, /This message: a follow-up I cancel/);
    const state = await chat.state();
    assert.equal(state.task, "Change old to new");
    assert.equal(state.openTurns.length, 0);
    const card = state.transcript.at(-1)!.model!.actions[0]!;
    assert.equal(card.offerApply, true);
    // The worktree moving between dialog and click refuses the stale confirmation.
    await chat.command({ type: "attach", paths: ["a.txt"] });
    const shown = await chat.command({ type: "send", text: "go" });
    assert.ok(shown.ok && shown.confirm?.token);
    await writeFile(join(root, "a.txt"), "edited meanwhile\n");
    const stale = await chat.command({
      type: "send",
      text: "go",
      confirmed: true,
      token: shown.confirm.token,
    });
    assert.equal(stale.ok, false);
    assert.equal((await chat.state()).openTurns.length, 0);
  } finally {
    await done();
  }
});

test("apply re-checks a patch whose files moved, and refuses a patch it did not show", async () => {
  const lines = (first: string, middle: string): string =>
    `${first}\n2\n3\n4\n5\n6\n7\n${middle}\n9\n10\n`;
  const { chat, root, done } = await service({ "a.txt": lines("1", "old") });
  try {
    const first = await send(chat, "Change old to new");
    await chat.command({ type: "accept", raw: editReply(first.turnId, "old", "new") });
    // A formatter touches the file away from the edited text.
    await writeFile(join(root, "a.txt"), lines("one", "old"));
    const asked = await chat.command({ type: "applyPatch" });
    assert.ok(asked.ok && asked.confirm?.token, JSON.stringify(asked));
    assert.match(asked.confirm.detail, /re-checked and still applies/);
    // A newer reply lands before the click; the dialog's patch is no longer the held one.
    const second = await send(chat, "Actually say newer");
    await chat.command({ type: "accept", raw: editReply(second.turnId, "old", "newer") });
    const refused = await chat.command({
      type: "applyPatch",
      confirmed: true,
      token: asked.confirm.token,
    });
    assert.equal(refused.ok, false);
    assert.match((refused as Extract<CommandResult, { ok: false }>).error, /different reply/);
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), lines("one", "old"));
    const again = await chat.command({ type: "applyPatch" });
    assert.ok(again.ok && again.confirm?.token);
    const applied = await chat.command({
      type: "applyPatch",
      confirmed: true,
      token: again.confirm.token,
    });
    assert.equal(applied.ok, true);
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), lines("one", "newer"));
  } finally {
    await done();
  }
});

test("a double submit is not a rejection, and dismissing an absent banner succeeds", async () => {
  const { chat, done } = await service();
  try {
    const first = await send(chat, "Change old to new");
    const raw = response(first.turnId, [{ type: "note", text: "n" }]);
    assert.equal((await chat.command({ type: "accept", raw })).ok, true);
    const twice = await chat.command({ type: "accept", raw });
    assert.ok(twice.ok && twice.accepted);
    assert.equal(twice.notice?.tone, "warn");
    assert.equal(twice.copy, undefined, "the clipboard is left alone");
    assert.equal((await chat.state()).rejection, null);
    assert.equal((await chat.command({ type: "dismissRejection" })).ok, true);
  } finally {
    await done();
  }
});

test("the ask bar shows what one gesture answers, including a late reply's asks", async () => {
  const { chat, done } = await service({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
  try {
    const first = await send(chat, "t");
    const second = await send(chat, "more");
    await chat.command({
      type: "accept",
      raw: asks(second.turnId, [{ ask: "file", path: "b.txt", reason: "r" }]),
    });
    // A late reply to the older message: its asks are actionable too, and older than b's.
    await chat.command({
      type: "accept",
      raw: asks(first.turnId, [{ ask: "file", path: "c.txt", reason: "r" }]),
    });
    const shown = (await chat.state()).pendingAsks.map((entry) => entry.display);
    assert.deepEqual(shown, ["b.txt", "c.txt"]);
    await chat.command({ type: "acceptAllAsks" });
    const state = await chat.state();
    assert.deepEqual(state.pendingAsks, []);
    assert.deepEqual(
      state.chips.filter((chip) => chip.kind === "source").map((chip) => chip.value),
      ["b.txt", "c.txt"],
    );
    // After a message goes out, nothing is left pending to be granted into a later turn.
    const third = await send(chat, "");
    await chat.command({
      type: "accept",
      raw: asks(third.turnId, [{ ask: "file", path: "a.txt", reason: "r" }]),
    });
    await send(chat, "never mind");
    assert.deepEqual((await chat.state()).pendingAsks, []);
  } finally {
    await done();
  }
});

test("every state names the host instance that produced it", async () => {
  const { chat, done } = await service();
  try {
    const one = await chat.state();
    const two = await chat.state();
    assert.equal(one.instance, two.instance);
    assert.ok(two.version > one.version);
  } finally {
    await done();
  }
});
