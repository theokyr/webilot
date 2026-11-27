import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../packages/server/src/server.js";
import { parseArguments } from "../packages/server/src/bin.js";
import { SessionStore } from "../packages/infra/src/session-store.js";
import type { RequestEnvelope } from "../packages/domain/src/protocol.js";
import { frame, reply } from "./helpers.js";

// The command allowlist is read from the user configuration directory. Pointing at an absent
// one keeps a developer's real allowlist out of what these tests observe.
process.env.XDG_CONFIG_HOME = join(tmpdir(), "webilot-absent-config");
// Sessions live under the operator's home directory. Each test repository is its own temporary
// path and therefore its own project, so one shared test home keeps them apart anyway.
process.env.WEBILOT_HOME = join(tmpdir(), "webilot-test-home");

const TOKEN = "t".repeat(43);

async function repository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "webilot-server-"));
  const git = (...args: string[]): void => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  await writeFile(join(root, "a.txt"), "old\n");
  git("add", "-A");
  git("commit", "-qm", "initial");
  return root;
}

/** A hand-written request, because fetch silently replaces any Host header it is given. */
function raw(port: number, lines: string[]): Promise<string> {
  return new Promise((settle, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.end(`${[...lines, "connection: close", "", ""].join("\r\n")}`);
    });
    let text = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      text += chunk;
    });
    socket.on("end", () => settle(text));
    socket.on("error", reject);
  });
}

test("the guard admits only a same-origin loopback request carrying the token", async () => {
  const root = await repository();
  const server = await createServer({ repository: root, port: 0, token: TOKEN });
  const origin = `http://127.0.0.1:${server.port}`;
  const auth = { authorization: `Bearer ${TOKEN}` };
  const status = async (headers: Record<string, string>): Promise<number> =>
    (
      await fetch(`${origin}/api/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ rev: 0 }),
      })
    ).status;
  try {
    assert.equal((await fetch(`${origin}/api/snapshot`)).status, 401);
    // Equal length, so the comparison reaches timingSafeEqual rather than short-circuiting on
    // the length check that keeps timingSafeEqual from throwing.
    const wrong = { authorization: `Bearer ${"x".repeat(TOKEN.length)}` };
    assert.equal((await fetch(`${origin}/api/snapshot`, { headers: wrong })).status, 401);
    assert.equal(
      await status({ ...auth, origin: "http://evil.com", "content-type": "application/json" }),
      403,
    );
    assert.equal(await status({ ...auth, origin, "content-type": "text/plain" }), 415);
    // DNS rebinding survives an Origin check — the origin genuinely is the attacker's own —
    // and is stopped here alone, so this case has to reach the wire unmediated.
    const rebound = await raw(server.port, [
      "GET /api/snapshot HTTP/1.1",
      "host: evil.com",
      `authorization: Bearer ${TOKEN}`,
    ]);
    assert.match(rebound, /^HTTP\/1\.1 403 /);
    assert.match(rebound, /not a loopback authority/);
    // A rejection matrix means nothing without the accepted case that gives it contrast.
    assert.equal((await fetch(`${origin}/api/snapshot`, { headers: auth })).status, 200);
  } finally {
    await server.close("the test finished");
    await rm(root, { recursive: true, force: true });
  }
});

test("a session lock is taken only on demand and released by shutdown", async () => {
  const root = await repository();
  const server = await createServer({ repository: root, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${server.port}`;
  const sessions = new SessionStore(server.engine.root).base;
  try {
    // Booting creates no session, so a restarted server neither litters nor locks.
    assert.deepEqual(await readdir(sessions).catch(() => []), []);
    const created = (await (
      await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          origin: base,
          "content-type": "application/json",
        },
        body: JSON.stringify({ rev: 0 }),
      })
    ).json()) as { snapshot: { session?: { id: string } } };
    const lock = join(sessions, created.snapshot.session!.id, "writer.lock");
    assert.equal(existsSync(lock), true);
    // An open SSE response keeps its socket alive. Without closeAllConnections() the close
    // never resolves, the process is killed hard, and this lock survives into the manual
    // recovery the spec deliberately leaves to a human.
    const stream = await fetch(`${base}/api/events?t=${TOKEN}`);
    assert.equal(stream.status, 200);
    await server.close("the test finished");
    assert.equal(existsSync(lock), false);
    await stream.body?.cancel().catch(() => undefined);
  } finally {
    await server.close("the test finished");
    await rm(root, { recursive: true, force: true });
  }
});

test("web session edits preserve the system prompt and structured source regions", async () => {
  const root = await repository();
  const server = await createServer({ repository: root, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${server.port}`;
  const headers = {
    authorization: `Bearer ${TOKEN}`,
    origin: base,
    "content-type": "application/json",
  };
  const send = (path: string, value: unknown): Promise<Response> =>
    fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(value) });
  try {
    const created = (await (await send("/api/sessions", { rev: 0 })).json()) as {
      rev: number;
      snapshot: { systemPrompt: string };
    };
    assert.match(created.snapshot.systemPrompt, /never unified diffs/);
    const promptedResponse = await send("/api/session/system-prompt", {
      rev: created.rev,
      systemPrompt: "Keep hunk counts exact.",
    });
    assert.equal(promptedResponse.status, 200);
    const prompted = (await promptedResponse.json()) as {
      rev: number;
      snapshot: { systemPrompt: string };
    };
    assert.equal(prompted.snapshot.systemPrompt, "Keep hunk counts exact.");
    assert.equal(
      (
        await send("/api/session/system-prompt", {
          rev: prompted.rev,
          systemPrompt: "",
          unknown: true,
        })
      ).status,
      400,
    );
    const first = (await (
      await send("/api/context/selection", {
        rev: prompted.rev,
        mode: "range",
        path: "a.txt",
        start: 1,
        end: 1,
      })
    ).json()) as { rev: number };
    const secondResponse = await send("/api/context/selection", {
      rev: first.rev,
      mode: "range",
      path: "a.txt",
      start: 1,
      end: null,
    });
    assert.equal(secondResponse.status, 200);
    const second = (await secondResponse.json()) as {
      rev: number;
      snapshot: { selections: Array<{ path: string; start: number; end: number | null }> };
    };
    assert.deepEqual(second.snapshot.selections, [
      { index: 1, label: "a.txt:1", path: "a.txt", start: 1, end: 1 },
      { index: 2, label: "a.txt:1-", path: "a.txt", start: 1, end: null },
    ]);
    assert.equal(
      (
        await send("/api/context/selection", {
          rev: second.rev,
          mode: "whole",
          path: "a.txt",
          unknown: true,
        })
      ).status,
      400,
    );
  } finally {
    await server.close("the test finished");
    await rm(root, { recursive: true, force: true });
  }
});

test("a send consumes staging and grant-all approves every pending file ask over the API", async () => {
  const root = await repository();
  await writeFile(join(root, "b.txt"), "old\n");
  await writeFile(join(root, "c.txt"), "old\n");
  const server = await createServer({ repository: root, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${server.port}`;
  const headers = {
    authorization: `Bearer ${TOKEN}`,
    origin: base,
    "content-type": "application/json",
  };
  const send = async <T>(path: string, value: unknown): Promise<T> => {
    const response = await fetch(`${base}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(value),
    });
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    return JSON.parse(text) as T;
  };
  try {
    const created = await send<{ rev: number }>("/api/sessions", { rev: 0 });
    const tasked = await send<{ rev: number }>("/api/session/task", {
      rev: created.rev,
      task: "t",
    });
    const staged = await send<{ rev: number }>("/api/context", { rev: tasked.rev, spec: "a.txt" });
    const built = await send<{
      rev: number;
      json: string;
      snapshot: { selections: unknown[] };
    }>("/api/request/build", { rev: staged.rev });
    // Building consumed the staged selection; the persisted request carries the bytes.
    assert.deepEqual(built.snapshot.selections, []);
    const request = JSON.parse(built.json) as RequestEnvelope;
    const raw = frame(
      reply(
        request,
        [
          {
            type: "request_context",
            requests: [
              { ask: "file", path: "b.txt", reason: "need b" },
              { ask: "file", path: "c.txt", reason: "need c" },
            ],
          },
        ],
        { status: "needs_context" },
      ),
    );
    const received = await send<{ rev: number }>("/api/response/receive", {
      rev: built.rev,
      raw,
    });
    const granted = await send<{
      rev: number;
      granted: string[];
      failed: unknown[];
      snapshot: { selections: Array<{ label: string }> };
    }>("/api/asks/grant-all", { rev: received.rev });
    assert.deepEqual(granted.granted, ["b.txt", "c.txt"]);
    assert.deepEqual(granted.failed, []);
    assert.deepEqual(
      granted.snapshot.selections.map((selection) => selection.label),
      ["b.txt", "c.txt"],
    );
  } finally {
    await server.close("the test finished");
    await rm(root, { recursive: true, force: true });
  }
});

test("a lock left by a dead writer can be reported and broken from the console", async () => {
  const root = await repository();
  const server = await createServer({ repository: root, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${server.port}`;
  const headers = {
    authorization: `Bearer ${TOKEN}`,
    origin: base,
    "content-type": "application/json",
  };
  const list = async (): Promise<
    Array<{ sessionId: string; locked: { pid?: number; live?: boolean } | null }>
  > =>
    (await (await fetch(`${base}/api/sessions`, { headers })).json()) as Array<{
      sessionId: string;
      locked: { pid?: number; live?: boolean } | null;
    }>;
  const send = (path: string, value: unknown): Promise<Response> =>
    fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(value) });
  try {
    const created = (await (await send("/api/sessions", { rev: 0 })).json()) as {
      rev: number;
      snapshot: { session?: { id: string } };
    };
    const id = created.snapshot.session!.id;
    const store = new SessionStore(server.engine.root);
    const lock = join(store.dir(id), "writer.lock");

    // This process holds it: it is listed as live, and unlocking is refused rather than
    // leaving the engine writing to a session whose claim it just dropped.
    const held = (await list()).find((entry) => entry.sessionId === id)!;
    assert.equal(held.locked?.pid, process.pid);
    assert.equal(held.locked?.live, true);
    const refused = await send("/api/sessions/unlock", { rev: created.rev, sessionId: id });
    assert.equal(refused.status, 409);
    assert.equal(existsSync(lock), true);

    // A lock left by a writer that is gone reports a pid nothing is running under, and breaking
    // it removes the directory without opening or altering the session. Moving the engine to a
    // second session drops its claim; what is left behind stands in for the dead writer's.
    await server.engine.newSession();
    await mkdir(lock, { recursive: true });
    await writeFile(
      join(lock, "owner.json"),
      JSON.stringify({
        pid: 2 ** 22 - 1,
        hostname: "some-other-host",
        at: new Date().toISOString(),
      }),
    );
    const stale = (await list()).find((entry) => entry.sessionId === id)!;
    // Liveness on another host is not observable here, so it is not claimed either way.
    assert.equal(stale.locked?.live, undefined);
    const rev = (await (await fetch(`${base}/api/snapshot`, { headers })).json()) as {
      rev: number;
    };
    const broken = await send("/api/sessions/unlock", { rev: rev.rev, sessionId: id });
    assert.equal(broken.status, 200);
    assert.equal(existsSync(lock), false);
    assert.equal((await list()).find((entry) => entry.sessionId === id)?.locked, null);
    // The session itself survived, so it can simply be resumed.
    assert.equal(existsSync(join(store.dir(id), "state.json")), true);
  } finally {
    await server.close("the test finished");
    await rm(root, { recursive: true, force: true });
  }
});

test("an omitted repository is the current working directory", () => {
  assert.equal(parseArguments([]).repository, process.cwd());
  assert.equal(parseArguments(["--port", "0"]).repository, process.cwd());
  assert.equal(parseArguments(["--port", "0"]).port, 0);
  // A flag is never eaten as the pathspec, so a typo still names itself.
  assert.throws(() => parseArguments(["--nope"]), /Unknown option: --nope/);
  assert.throws(() => parseArguments(["--help"]), /Usage:/);
  assert.equal(parseArguments(["/repo"]).repository, "/repo");
});

test("--max-output-tokens moves the stated budget and refuses a nonsense one", () => {
  // Unset means the engine default, which is what a request states when no flag is given.
  assert.equal(parseArguments(["/repo"]).maxOutputTokens, undefined);
  assert.equal(parseArguments(["/repo", "--max-output-tokens", "32000"]).maxOutputTokens, 32000);
  for (const value of ["0", "-1", "1.5", "lots"])
    assert.throws(
      () => parseArguments(["/repo", "--max-output-tokens", value]),
      /positive whole number/,
    );
});
