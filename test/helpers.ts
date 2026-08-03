import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, type EngineOptions } from "../packages/core/src/engine.js";
import type { RepositoryPort } from "../packages/core/src/ports.js";
import { fileContext } from "../packages/infra/src/file-context.js";
import { gitRepository } from "../packages/infra/src/git-repository.js";
import { SessionStore } from "../packages/infra/src/session-store.js";
import type { RequestEnvelope, ResponseAction } from "../packages/domain/src/protocol.js";

export interface Fixture {
  root: string;
  store: SessionStore;
  engine: Engine;
  git(...args: string[]): void;
}

/**
 * A committed one-file Git repository with an engine already opened on it.
 *
 * The repository port is injectable because the store refuses to create a second session while
 * it still holds a lock: a test that wants to observe port calls must reuse this one engine.
 */
export async function fixture(
  files: Record<string, string> = { "a.txt": "old\n" },
  options: EngineOptions = {},
  repository: RepositoryPort = gitRepository,
): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "webilot-fixture-"));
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
  const store = new SessionStore(root, join(root, ".webilot-home"));
  const engine = new Engine(root, store, repository, fileContext, {
    maxOutputTokens: 1000,
    ...options,
  });
  await engine.open();
  return { root, store, engine, git };
}

export function frame(value: unknown): string {
  return `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
}

/** A schema-valid response bound to the active request. */
export function reply(
  request: RequestEnvelope,
  actions: ResponseAction[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    protocol: "webilot/1",
    kind: "response",
    sessionId: request.sessionId,
    turnId: request.turnId,
    requestDigest: request.requestDigest,
    status: "complete",
    summary: "Summary",
    actions,
    continuation: null,
    ...overrides,
  };
}

export function diff(path: string, from: string, to: string): string {
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
}
