import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  CopilotChatSource,
  applyCopilotOps,
  parseCopilotSessionFile,
  toForeignChatSession,
} from "../packages/infra/src/copilot-chat.js";
import { importForeignSessions } from "../packages/core/src/migration.js";
import { SessionStore } from "../packages/infra/src/session-store.js";

/** The shapes below mirror real Copilot Chat session files observed on disk (format version 3). */
const snapshot = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: 3,
  creationDate: 1784204008179,
  initialLocation: "panel",
  responderUsername: "",
  sessionId: "a891d74e-1c5f-45d5-bfc3-51b5440fe6e1",
  requests: [],
  ...over,
});

const request = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  requestId: "request_1",
  timestamp: 1784204053008,
  message: { text: "test", parts: [] },
  variableData: { variables: [] },
  response: [],
  ...over,
});

test("the jsonl op log replays: snapshot, set-at-path, append-at-path, unknown ops dropped", () => {
  const lines = [
    JSON.stringify({ kind: 0, v: snapshot() }),
    JSON.stringify({ kind: 1, k: ["customTitle"], v: "Test request" }),
    JSON.stringify({ kind: 2, k: ["requests"], v: [request()] }),
    JSON.stringify({ kind: 9, k: ["requests"], v: "future format" }),
    JSON.stringify({ kind: 1, k: ["requests", 0, "modelId"], v: "copilot/auto" }),
    JSON.stringify({ kind: 1, k: ["no", "such", "path"], v: "ignored" }),
    "not json at all",
  ];
  const session = applyCopilotOps(lines)!;
  assert.equal(session.customTitle, "Test request");
  const requests = session.requests as Record<string, unknown>[];
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.modelId, "copilot/auto");
});

test("a later full snapshot supersedes earlier ops", () => {
  const session = applyCopilotOps([
    JSON.stringify({ kind: 0, v: snapshot() }),
    JSON.stringify({ kind: 1, k: ["customTitle"], v: "Old" }),
    JSON.stringify({ kind: 0, v: snapshot({ customTitle: "New" }) }),
  ])!;
  assert.equal(session.customTitle, "New");
});

test("both file formats parse; garbage yields nothing", () => {
  assert.equal(parseCopilotSessionFile("a.json", JSON.stringify(snapshot()))!.version, 3);
  assert.equal(
    parseCopilotSessionFile("a.jsonl", `${JSON.stringify({ kind: 0, v: snapshot() })}\n`)!.version,
    3,
  );
  assert.equal(parseCopilotSessionFile("a.json", "{broken"), undefined);
  assert.equal(parseCopilotSessionFile("a.json", '"a string"'), undefined);
});

test("responses reduce to merged prose and named omissions, in order", () => {
  const raw = snapshot({
    customTitle: "Streams",
    requests: [
      request({
        message: { text: "Explain streams", parts: [] },
        response: [
          { kind: "mcpServersStarting", didStartServerIds: [] },
          { kind: "thinking", value: "hidden reasoning", id: "thinking_0" },
          { kind: "markdownContent", content: { value: "Streams move " } },
          { kind: "inlineReference", inlineReference: { name: "stream.ts" } },
          { kind: "markdownContent", content: { value: " bytes lazily." } },
          { kind: "toolInvocationSerialized", toolId: "read_file" },
          { kind: "textEditGroup", uri: { path: "/repo/src/stream.ts" } },
          { kind: "progressMessage", content: { value: "Working…" } },
          { kind: "unknownFutureKind", payload: 1 },
        ],
      }),
      request({
        requestId: "request_2",
        message: "plain string message",
        response: [{ value: "Oldest serialization reply." }],
        isCanceledRequest: true,
      }),
    ],
  });
  const session = toForeignChatSession(raw, "/x/y.jsonl", "vscode-copilot");
  assert.equal(session.title, "Streams");
  assert.equal(session.sourceSessionId, "a891d74e-1c5f-45d5-bfc3-51b5440fe6e1");
  assert.equal(session.createdAt, new Date(1784204008179).toISOString());
  assert.equal(session.turns.length, 2);
  const [first, second] = session.turns;
  assert.equal(first!.userText, "Explain streams");
  assert.equal(first!.at, new Date(1784204053008).toISOString());
  assert.deepEqual(first!.parts, [
    { kind: "omitted", label: "a reasoning trace" },
    { kind: "prose", text: "Streams move `stream.ts` bytes lazily." },
    { kind: "omitted", label: "a tool call (read_file)" },
    { kind: "omitted", label: "file edits to stream.ts" },
    { kind: "omitted", label: "unsupported content (unknownFutureKind)" },
  ]);
  assert.equal(second!.userText, "plain string message");
  assert.deepEqual(second!.parts, [
    { kind: "prose", text: "Oldest serialization reply." },
    { kind: "omitted", label: "a response the source marked incomplete or canceled" },
  ]);
});

test("an attached image is named as an omission", () => {
  const raw = snapshot({
    requests: [
      request({
        message: { text: "what is in this picture" },
        variableData: { variables: [{ kind: "image", name: "shot.png" }] },
        response: [{ kind: "markdownContent", content: { value: "A cat." } }],
      }),
    ],
  });
  const parts = toForeignChatSession(raw, "/x/y.jsonl", "vscode-copilot").turns[0]!.parts;
  assert.deepEqual(parts.at(-1), { kind: "omitted", label: "an attached image" });
});

async function fixtureUserDir(
  base: string,
  hash: string,
  folder: string | undefined,
  files: Record<string, string>,
): Promise<string> {
  const userDir = join(base, "User");
  const storage = join(userDir, "workspaceStorage", hash);
  const chat = join(storage, "chatSessions");
  await mkdir(chat, { recursive: true });
  if (folder)
    await writeFile(
      join(storage, "workspace.json"),
      JSON.stringify({ folder: pathToFileURL(folder).toString() }),
    );
  for (const [name, content] of Object.entries(files)) await writeFile(join(chat, name), content);
  return userDir;
}

test("discovery attributes conversations by workspace folder and ignores other repositories", async () => {
  const base = await mkdtemp(join(tmpdir(), "webilot-copilot-"));
  const repo = join(base, "repo");
  const other = join(base, "other");
  await mkdir(join(repo, "sub"), { recursive: true });
  await mkdir(other, { recursive: true });
  try {
    const answered = snapshot({
      sessionId: "s-match",
      customTitle: "Matched",
      requests: [
        request({
          message: { text: "hi" },
          response: [{ kind: "markdownContent", content: { value: "hello" } }],
        }),
      ],
    });
    const userDir = await fixtureUserDir(base, "aaaa", repo, {
      "one.jsonl": `${JSON.stringify({ kind: 0, v: answered })}\n`,
      "legacy.json": JSON.stringify(
        snapshot({ sessionId: "s-legacy", requests: [request({ message: { text: "old" } })] }),
      ),
      "ignored.txt": "not a session",
    });
    // A workspace on a subfolder of the repository is attributed to the repository.
    await fixtureUserDir(base, "bbbb", join(repo, "sub"), {
      "two.jsonl": `${JSON.stringify({ kind: 0, v: snapshot({ sessionId: "s-sub", requests: [request()] }) })}\n`,
    });
    // Another repository's workspace, a parent folder, and a storage dir with no
    // workspace.json all stay out.
    await fixtureUserDir(base, "cccc", other, {
      "three.jsonl": `${JSON.stringify({ kind: 0, v: snapshot({ sessionId: "s-other" }) })}\n`,
    });
    await fixtureUserDir(base, "dddd", base, {
      "four.jsonl": `${JSON.stringify({ kind: 0, v: snapshot({ sessionId: "s-parent" }) })}\n`,
    });
    await fixtureUserDir(base, "eeee", undefined, {
      "five.jsonl": `${JSON.stringify({ kind: 0, v: snapshot({ sessionId: "s-nometa" }) })}\n`,
    });
    const source = new CopilotChatSource({ userDirs: [userDir, join(base, "missing", "User")] });
    const found = await source.discover(repo);
    assert.deepEqual(found.map((s) => s.sourceSessionId).sort(), ["s-legacy", "s-match", "s-sub"]);
    // End to end: discovered conversations import once, and a re-run converges to zero.
    const store = new SessionStore(repo, join(base, ".webilot-home"));
    const report = await importForeignSessions(store, found, "repo");
    assert.equal(report.imported.length, 3);
    const again = await importForeignSessions(store, await source.discover(repo), "repo");
    assert.equal(again.imported.length, 0);
    assert.equal(again.skippedExisting, 3);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
