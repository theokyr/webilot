import test from "node:test";
import assert from "node:assert/strict";
import { parseCommand } from "../packages/tui/src/commands.js";
import { fixture, frame, reply } from "./helpers.js";
test("command parser is deterministic", () => {
  assert.deepEqual(parseCommand("hello world"), { command: "task", argument: "hello world" });
  assert.deepEqual(parseCommand(" /ADD src/a.ts:1- "), { command: "add", argument: "src/a.ts:1-" });
  assert.equal(parseCommand("  "), null);
});

test("command output packs once and retires after a built request carries it", async () => {
  const { engine } = await fixture();
  await engine.setTask("Investigate the worktree");
  await engine.addSelection({ path: "a.txt" });
  const first = await engine.buildRequest();
  await engine.receive(
    frame(
      reply(
        first.request,
        [
          {
            type: "request_command",
            argv: ["git", "status"],
            purpose: "inspect the worktree",
            expect: "both",
          },
        ],
        { status: "needs_context" },
      ),
    ),
  );
  const ask = engine.state.askLedger.find((entry) => entry.kind === "command");
  assert.ok(ask);
  assert.equal(ask.status, "pending");
  await engine.attachCommandOutput(ask.id, "On branch master\n", "", 0);
  // A preview is not a delivery: it must retire nothing.
  await engine.previewRequest();
  assert.equal(engine.state.askLedger.find((entry) => entry.id === ask.id)?.carriedIn, undefined);
  const second = await engine.buildRequest();
  const label = `command:${ask.id}`;
  const carried = second.request.context.filter((item) => item.label === label);
  assert.equal(carried.length, 1);
  assert.match(carried[0]!.content, /On branch master/);
  assert.equal(
    engine.state.askLedger.find((entry) => entry.id === ask.id)?.carriedIn,
    second.turnId,
  );
  // The chat already holds the bytes: the next request must not repeat them.
  const third = await engine.buildRequest();
  assert.ok(!third.request.context.some((item) => item.label === label));
  // Fresh output for the same ask has been carried nowhere and packs again.
  await engine.attachCommandOutput(ask.id, "nothing to commit\n", "", 0);
  const fourth = await engine.buildRequest();
  const again = fourth.request.context.filter((item) => item.label === label);
  assert.equal(again.length, 1);
  assert.match(again[0]!.content, /nothing to commit/);
});
