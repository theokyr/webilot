import test from "node:test";
import assert from "node:assert/strict";
import { parseCommand } from "../packages/tui/src/commands.js";
test("command parser is deterministic", () => {
  assert.deepEqual(parseCommand("hello world"), { command: "task", argument: "hello world" });
  assert.deepEqual(parseCommand(" /ADD src/a.ts:1- "), { command: "add", argument: "src/a.ts:1-" });
  assert.equal(parseCommand("  "), null);
});
