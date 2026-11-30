import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, type Host } from "../packages/host/src/server.js";
import { parseArguments } from "../packages/host/src/bin.js";
import { parseArguments as parseCli } from "../packages/cli/src/bin.js";
import type { ChatState, CommandResult } from "../packages/app/src/contract.js";

// The command allowlist is read from the user configuration directory. Pointing at an absent
// one keeps a developer's real allowlist out of what these tests observe.
process.env.XDG_CONFIG_HOME = join(tmpdir(), "webilot-absent-config");

const TOKEN = "t".repeat(43);

async function repository(files: Record<string, string> = { "a.txt": "old\n" }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "webilot-host-"));
  const git = (...args: string[]): void => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(root, name, ".."), { recursive: true });
    await writeFile(join(root, name), content);
  }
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
    socket.on("data", (chunk: string) => (text += chunk));
    socket.on("end", () => settle(text));
    socket.on("error", reject);
  });
}

interface Client {
  open(path: string): Promise<{ id: string; root: string; name: string }>;
  command(repo: string, command: unknown): Promise<CommandResult>;
  query<T>(repo: string, query: unknown): Promise<T>;
  state(repo: string): Promise<ChatState>;
}

function client(host: Host): Client {
  const origin = `http://127.0.0.1:${host.port}`;
  const post = async (path: string, body: unknown): Promise<unknown> => {
    const response = await fetch(`${origin}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const value = (await response.json()) as unknown;
    assert.equal(response.status, 200, JSON.stringify(value));
    return value;
  };
  return {
    open: (path) => post("/api/repos/open", { path }) as never,
    command: (repo, command) => post(`/api/r/${repo}/command`, { command }) as never,
    query: (repo, query) => post(`/api/r/${repo}/query`, { query }) as never,
    state: async (repo) =>
      (await (
        await fetch(`${origin}/api/r/${repo}/state`, {
          headers: { authorization: `Bearer ${TOKEN}` },
        })
      ).json()) as ChatState,
  };
}

interface Events {
  states: ChatState[];
  notices: { text: string; tone: string }[];
  /** Resolves with the first frame, already seen or still to come, that satisfies `match`. */
  state(match: (state: ChatState) => boolean): Promise<ChatState>;
  notice(match: RegExp): Promise<{ text: string; tone: string }>;
  close(): void;
}

/** A real SSE subscriber on one repository's stream, as the browser's EventSource would be. */
async function subscribe(host: Host, repo: string): Promise<Events> {
  const abort = new AbortController();
  const response = await fetch(
    `http://127.0.0.1:${host.port}/api/r/${repo}/events?t=${encodeURIComponent(TOKEN)}`,
    { signal: abort.signal },
  );
  assert.equal(response.status, 200);
  const states: ChatState[] = [];
  const notices: { text: string; tone: string }[] = [];
  const waiters = new Set<() => void>();
  let transcript: ChatState["transcript"] = [];
  void (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of response.body!) {
        buffer += decoder.decode(chunk as Uint8Array, { stream: true });
        let end;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const name = /^event: (.+)$/m.exec(block)?.[1];
          const data = /^data: (.+)$/m.exec(block)?.[1];
          if (!name || !data) continue;
          if (name === "state") {
            const next = JSON.parse(data) as ChatState;
            if (next.transcript) transcript = next.transcript;
            else next.transcript = transcript;
            states.push(next);
          } else if (name === "notice") notices.push(JSON.parse(data));
          for (const wake of waiters) wake();
        }
      }
    } catch {
      /* aborted */
    }
  })();
  const until = <T>(find: () => T | undefined, what: string): Promise<T> =>
    new Promise((settle, fail) => {
      const timer = setTimeout(() => {
        waiters.delete(check);
        fail(new Error(`timed out waiting for ${what}`));
      }, 5000);
      const check = (): void => {
        const found = find();
        if (found === undefined) return;
        clearTimeout(timer);
        waiters.delete(check);
        settle(found);
      };
      waiters.add(check);
      check();
    });
  return {
    states,
    notices,
    state: (match) => until(() => states.find(match), "a matching state"),
    notice: (match) => until(() => notices.find((n) => match.test(n.text)), String(match)),
    close: () => abort.abort(),
  };
}

/**
 * Holds every search on this repository's engine until `release` is called, so a test can watch
 * what the operator sees while searches are still running. The engine is private to the chat; a
 * test reaching for it is the only way to hold a real `git grep` open deterministically.
 */
async function holdSearches(
  host: Host,
  repo: string,
): Promise<{ release(): void; started: number }> {
  const chat = await host.workspace.get(repo);
  const engine = (chat as unknown as { engine: { searchAsk(id: string): Promise<unknown[]> } })
    .engine;
  const original = engine.searchAsk.bind(engine);
  let release!: () => void;
  const gate = new Promise<void>((done) => (release = done));
  const handle = { release, started: 0 };
  engine.searchAsk = async (id) => {
    handle.started++;
    await gate;
    return original(id);
  };
  return handle;
}

async function withHost(run: (host: Host, home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "webilot-host-home-"));
  const host = await createHost({ token: TOKEN, home });
  try {
    await run(host, home);
  } finally {
    await host.close("the test finished");
    await rm(home, { recursive: true, force: true });
  }
}

test("the guard admits only a same-origin loopback request carrying the token", async () => {
  await withHost(async (host) => {
    const origin = `http://127.0.0.1:${host.port}`;
    const auth = { authorization: `Bearer ${TOKEN}` };
    const status = async (headers: Record<string, string>): Promise<number> =>
      (await fetch(`${origin}/api/repos/open`, { method: "POST", headers, body: "{}" })).status;
    assert.equal((await fetch(`${origin}/api/repos`)).status, 401);
    const wrong = { authorization: `Bearer ${"x".repeat(TOKEN.length)}` };
    assert.equal((await fetch(`${origin}/api/repos`, { headers: wrong })).status, 401);
    assert.equal(
      await status({ ...auth, origin: "http://evil.com", "content-type": "application/json" }),
      403,
    );
    assert.equal(await status({ ...auth, origin, "content-type": "text/plain" }), 415);
    const rebound = await raw(host.port, [
      "GET /api/repos HTTP/1.1",
      "host: evil.com",
      `authorization: Bearer ${TOKEN}`,
    ]);
    assert.match(rebound, /^HTTP\/1\.1 403 /);
    assert.equal((await fetch(`${origin}/api/repos`, { headers: auth })).status, 200);
    // The page and bundle are inert and served without a token; nothing else is.
    const page = await fetch(`${origin}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    assert.equal((await fetch(`${origin}/package.json`)).status, 404);
  });
});

test("one host serves several repositories, and a path anywhere inside one resolves to it", async () => {
  const first = await repository({ "src/a.ts": "a\n" });
  const second = await repository();
  try {
    await withHost(async (host) => {
      const api = client(host);
      const one = await api.open(first);
      // A nested directory and a symlinked path name the same repository, not a new one.
      const alias = `${first}-link`;
      await symlink(first, alias);
      try {
        assert.equal((await api.open(join(first, "src"))).id, one.id);
        assert.equal((await api.open(join(alias, "src", "a.ts"))).id, one.id);
      } finally {
        await rm(alias, { force: true });
      }
      const two = await api.open(second);
      assert.notEqual(one.id, two.id);
      const states = await Promise.all([api.state(one.id), api.state(two.id)]);
      assert.deepEqual(
        states.map((state) => state.connected),
        [true, true],
      );
      assert.equal(states[0].repo?.name, one.name);
    });
  } finally {
    await rm(first, { recursive: true, force: true });
    await rm(second, { recursive: true, force: true });
  }
});

test("sending asks first, copies only on confirmation, and every client sees the same session", async () => {
  const root = await repository();
  try {
    await withHost(async (host) => {
      const api = client(host);
      const { id } = await api.open(root);
      // An absolute path from an editor resolves against the canonical root.
      const attached = await api.command(id, { type: "attach", paths: [join(root, "a.txt")] });
      assert.equal(attached.ok, true);
      const asked = await api.command(id, { type: "send", text: "Change old to new" });
      assert.ok(asked.ok && asked.confirm, "a send asks before anything is built");
      assert.equal(asked.copy, undefined);
      assert.equal((await api.state(id)).openTurns.length, 0);
      // A cancelled send saved nothing; the confirmation resends the same text with its token.
      assert.equal((await api.state(id)).task, "");
      const sent = await api.command(id, {
        type: "send",
        text: "Change old to new",
        confirmed: true,
        token: asked.confirm.token,
      });
      assert.ok(sent.ok && sent.copy);
      const request = JSON.parse(sent.copy) as { turnId: string; sessionId: string };
      // A second client of the same repository is on the same session, with the same open turn.
      const other = client(host);
      const seen = await other.state(id);
      assert.equal(seen.session?.id, request.sessionId);
      assert.deepEqual(
        seen.openTurns.map((turn) => turn.turnId),
        [request.turnId],
      );
      // An edit reply, without the digest, binds and yields a reviewed patch.
      const accepted = await other.command(id, {
        type: "accept",
        raw: JSON.stringify({
          protocol: "webilot/1",
          kind: "response",
          turnId: request.turnId,
          status: "complete",
          summary: "s",
          actions: [
            { type: "edit", path: "a.txt", summary: "s", edits: [{ find: "old", replace: "new" }] },
          ],
          continuation: null,
        }),
      });
      assert.ok(accepted.ok && accepted.accepted, JSON.stringify(accepted));
      const files = await api.query<{ path: string; before: string; after: string }[]>(id, {
        type: "patchFiles",
      });
      assert.deepEqual(files, [{ path: "a.txt", before: "old\n", after: "new\n" }]);
      const apply = await api.command(id, { type: "applyPatch" });
      assert.ok(apply.ok && apply.confirm);
      assert.equal(await readFile(join(root, "a.txt"), "utf8"), "old\n");
      assert.equal((await api.command(id, { type: "applyPatch", confirmed: true })).ok, true);
      assert.equal(await readFile(join(root, "a.txt"), "utf8"), "new\n");
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a repository's latest session is resumed rather than a new one created", async () => {
  const root = await repository();
  const home = await mkdtemp(join(tmpdir(), "webilot-host-home-"));
  try {
    let session: string | undefined;
    for (let round = 0; round < 2; round++) {
      const host = await createHost({ token: TOKEN, home });
      try {
        const api = client(host);
        const { id } = await api.open(root);
        const state = await api.state(id);
        if (round === 0) {
          session = state.session?.id;
          await api.command(id, { type: "setTask", text: "remember me" });
        } else {
          assert.equal(state.session?.id, session);
          assert.equal(state.task, "remember me");
        }
      } finally {
        // Closing releases the lock, so the next host can take the session.
        await host.close("round over");
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("file search is ranked, counted, and bounded; the tree browses one directory", async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 3000; i++) files[`pkg${i % 30}/module${i}.ts`] = "x\n";
  files["packages/server/src/api.ts"] = "x\n";
  const root = await repository(files);
  try {
    await withHost(async (host) => {
      const api = client(host);
      const { id } = await api.open(root);
      const found = await api.query<{
        items: { path: string }[];
        total: number;
        truncated: boolean;
      }>(id, { type: "files", query: "srvapi", limit: 5 });
      assert.equal(found.items[0]?.path, "packages/server/src/api.ts");
      const many = await api.query<{ items: unknown[]; total: number; truncated: boolean }>(id, {
        type: "files",
        query: "module",
        limit: 50,
      });
      assert.equal(many.items.length, 50);
      assert.equal(many.total, 3000);
      assert.equal(many.truncated, true);
      const tree = await api.query<{ dirs: string[]; files: string[] }>(id, {
        type: "tree",
        dir: "",
      });
      assert.equal(tree.dirs.length, 31);
      assert.deepEqual(tree.files, []);
      // Unknown query fields are refused at the boundary, as everywhere else.
      const origin = `http://127.0.0.1:${host.port}`;
      const bad = await fetch(`${origin}/api/r/${id}/query`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, origin, "content-type": "application/json" },
        body: JSON.stringify({ query: { type: "files", query: "x", regex: true } }),
      });
      assert.equal(bad.status, 400);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("host and CLI arguments parse, and nonsense is refused", () => {
  assert.deepEqual(parseArguments(["--port", "0", "--idle-minutes", "5"]), {
    port: 0,
    idleMinutes: 5,
    skillRoots: [],
  });
  assert.throws(() => parseArguments(["--port", "-1"]), /whole number/);
  assert.equal(parseCli(["--no-open"]).open, false);
  assert.equal(parseCli([]).repository, process.cwd());
});

test("searches run when a reply arrives, one gesture answers every ask, and searched asks retire once sent", async () => {
  const root = await repository({ "a.txt": "needle one\n", "b.txt": "needle two\n" });
  try {
    await withHost(async (host) => {
      const api = client(host);
      const { id } = await api.open(root);
      const events = await subscribe(host, id);
      const sent = await api.command(id, { type: "send", text: "find it", confirmed: true });
      assert.ok(sent.ok && sent.copy);
      const { turnId } = JSON.parse(sent.copy) as { turnId: string };
      const accepted = await api.command(id, {
        type: "accept",
        raw: JSON.stringify({
          protocol: "webilot/1",
          kind: "response",
          turnId,
          status: "needs_context",
          summary: "s",
          actions: [
            {
              type: "request_context",
              requests: [
                { ask: "search", query: "needle", reason: "where" },
                { ask: "search", query: "absent-text", reason: "is it there" },
                { ask: "file", path: "b.txt", reason: "read it" },
              ],
            },
          ],
          continuation: null,
        }),
      });
      assert.ok(accepted.ok, JSON.stringify(accepted));
      assert.match(accepted.notice?.text ?? "", /Running 2 searches locally/);
      // The searches finish after the reply is accepted, and report on the stream.
      await events.notice(/Ran 2 searches locally \(2 hits\)/);
      let state = await api.state(id);
      assert.deepEqual(
        state.pendingAsks.map((ask) => [ask.kind, ask.hits?.length]),
        [
          ["search", 2],
          ["search", 0],
          ["file", undefined],
        ],
      );
      const all = await api.command(id, { type: "acceptAllAsks" });
      assert.ok(all.ok);
      state = await api.state(id);
      assert.deepEqual(
        state.chips.map((chip) => chip.label),
        ["b.txt"],
      );
      // Sending carries the hits; the answered searches then stop asking for attention.
      await api.command(id, { type: "send", text: "next", confirmed: true });
      state = await api.state(id);
      assert.deepEqual(state.pendingAsks, []);
      events.close();
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the host fingerprint covers exactly the commands and queries the host accepts", async () => {
  const { commandSchema, querySchema } = await import("../packages/app/src/commands.js");
  const { COMMAND_TYPES, QUERY_TYPES } = await import("../packages/app/src/contract.js");
  const accepted = (schema: typeof commandSchema | typeof querySchema): string[] =>
    [...schema.optionsMap.keys()].map(String).sort();
  assert.deepEqual(accepted(commandSchema), [...COMMAND_TYPES].sort());
  assert.deepEqual(accepted(querySchema), [...QUERY_TYPES].sort());
  const { HOST_PROTOCOL } = await import("../packages/host/src/discovery.js");
  assert.match(HOST_PROTOCOL, /^5:[0-9a-f]{8}$/);
});

test("a refused command reads as one sentence, not a schema dump", async () => {
  await withHost(async (host) => {
    const root = await repository();
    try {
      const { id } = await client(host).open(root);
      const origin = `http://127.0.0.1:${host.port}`;
      const reply = await fetch(`${origin}/api/r/${id}/command`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, origin, "content-type": "application/json" },
        body: JSON.stringify({ command: { type: "fromTheFuture" } }),
      });
      assert.equal(reply.status, 400);
      const { message } = (await reply.json()) as { message: string };
      assert.match(message, /^The request was refused — type: .*reload the window/);
      assert.doesNotMatch(message, /\[|\{/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

test("a host of another protocol is stopped, named, and replaced", async () => {
  const { ensureHost, HOST_PROTOCOL, call, readRecord, alive } =
    await import("../packages/host/src/discovery.js");
  const { spawn } = await import("node:child_process");
  const home = await mkdtemp(join(tmpdir(), "webilot-replace-"));
  // An "old host": answers health with protocol 2 and exits when asked to shut down.
  const fake = spawn(
    process.execPath,
    [
      "-e",
      `const http=require("http"),fs=require("fs"),p=require("path");
       const s=http.createServer((q,r)=>{r.setHeader("content-type","application/json");
         if(q.url==="/api/shutdown"){r.end("{}");setTimeout(()=>process.exit(0),50);return;}
         r.end(JSON.stringify({protocol:2,pid:process.pid}));});
       s.listen(0,"127.0.0.1",()=>fs.writeFileSync(p.join(process.argv[1],"host.json"),
         JSON.stringify({protocol:2,port:s.address().port,token:"x",pid:process.pid,startedAt:"then"})));`,
      home,
    ],
    { stdio: "ignore" },
  );
  try {
    for (let i = 0; i < 50 && !(await readRecord(home)); i++)
      await new Promise((settle) => setTimeout(settle, 50));
    const replaced: number[] = [];
    const record = await ensureHost({
      protocol: HOST_PROTOCOL,
      home,
      command: [
        process.execPath,
        "--conditions=source",
        "--import",
        "tsx",
        "packages/host/src/bin.ts",
      ],
      onReplaced: (old) => replaced.push(old.pid),
    });
    assert.deepEqual(replaced, [fake.pid]);
    assert.notEqual(record.pid, fake.pid);
    assert.equal(alive(fake.pid!), false);
    assert.equal(record.protocol, HOST_PROTOCOL);
    await call(record, "POST", "/api/shutdown", {});
  } finally {
    fake.kill();
    await new Promise((settle) => setTimeout(settle, 300));
    await rm(home, { recursive: true, force: true });
  }
});

test("files from another repository or a plain folder attach as read-only reference", async () => {
  const root = await repository();
  const other = await repository({ "lib/b.txt": "elsewhere\n", "lib/c.txt": "more\n" });
  const plain = await mkdtemp(join(tmpdir(), "webilot-plain-"));
  await writeFile(join(plain, "notes.md"), "plain notes\n");
  await mkdir(join(plain, "node_modules"));
  await writeFile(join(plain, "node_modules", "skip.js"), "skipped\n");
  try {
    await withHost(async (host) => {
      const api = client(host);
      const { id } = await api.open(root);
      const attached = await api.command(id, {
        type: "attach",
        paths: [join(root, "a.txt"), join(other, "lib"), plain],
      });
      assert.ok(attached.ok, JSON.stringify(attached));
      const state = await api.state(id);
      assert.equal(state.chips.filter((chip) => chip.label.startsWith("↗ ")).length, 3);
      const sent = await api.command(id, { type: "send", text: "Read these", confirmed: true });
      assert.ok(sent.ok && sent.copy, JSON.stringify(sent));
      const request = JSON.parse(sent.copy) as {
        context: { kind: string; label: string; content: string }[];
        constraints: { allowedPaths: string[] };
      };
      const references = request.context.filter((item) => item.label.startsWith("reference:"));
      assert.equal(references.length, 3);
      assert.ok(references.every((item) => item.kind === "evidence"));
      assert.ok(references.some((item) => item.content.includes("elsewhere")));
      assert.ok(!references.some((item) => item.content.includes("skipped")));
      // Reference never authorizes: only the in-repository file is selected source.
      assert.deepEqual(request.constraints.allowedPaths, ["a.txt"]);
      // Like source, references are spent by the build.
      assert.equal((await api.state(id)).chips.filter((c) => c.kind === "source").length, 0);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
    await rm(plain, { recursive: true, force: true });
  }
});

test("a same-named repository elsewhere is a reference; the chat's own repository by another path is source", async () => {
  const base = await mkdtemp(join(tmpdir(), "webilot-twins-"));
  const mine = join(base, "work", "Project");
  const twin = join(base, "clones", "Project");
  try {
    for (const [dir, text] of [
      [mine, "mine\n"],
      [twin, "twin\n"],
    ] as const) {
      await mkdir(dir, { recursive: true });
      const git = (...args: string[]): void => {
        const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr);
      };
      git("init", "-q");
      git("config", "user.email", "test@example.invalid");
      git("config", "user.name", "Test");
      await writeFile(join(dir, "a.txt"), text);
      git("add", "-A");
      git("commit", "-qm", "initial");
    }
    const alias = join(base, "alias");
    await symlink(mine, alias);
    await withHost(async (host) => {
      const api = client(host);
      const { id, name } = await api.open(mine);
      assert.equal(name, "Project");
      const fromTwin = await api.command(id, { type: "attach", paths: [join(twin, "a.txt")] });
      assert.ok(fromTwin.ok, JSON.stringify(fromTwin));
      assert.match(fromTwin.notice?.text ?? "", /read-only reference/);
      const viaAlias = await api.command(id, { type: "attach", paths: [join(alias, "a.txt")] });
      assert.ok(viaAlias.ok, JSON.stringify(viaAlias));
      assert.doesNotMatch(viaAlias.notice?.text ?? "", /reference/);
      const chips = (await api.state(id)).chips.map((chip) => chip.label);
      // The twin is shown by its full path, so it cannot pass for this chat's own Project.
      assert.deepEqual(chips, ["a.txt", `↗ ${join(twin, "a.txt")}`]);
      const sent = await api.command(id, { type: "send", text: "Compare", confirmed: true });
      assert.ok(sent.ok && sent.copy, JSON.stringify(sent));
      const request = JSON.parse(sent.copy) as {
        context: { kind: string; label: string; content: string }[];
        constraints: { allowedPaths: string[] };
      };
      assert.deepEqual(request.constraints.allowedPaths, ["a.txt"]);
      const twinItem = request.context.find((item) => item.label.startsWith("reference:"));
      assert.equal(twinItem?.kind, "evidence");
      assert.match(twinItem?.content ?? "", /twin/);
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("repository roots compare case- and separator-insensitively only on Windows", async () => {
  const { sameRoot } = await import("../packages/infra/src/repository-path.js");
  assert.equal(sameRoot("C:\\src\\Project", "c:/SRC/project/", "win32"), true);
  assert.equal(sameRoot("C:\\src\\Project", "D:\\src\\Project", "win32"), false);
  assert.equal(sameRoot("/src/Project", "/src/project", "linux"), false);
  assert.equal(sameRoot("/src/Project", "/src/Project", "linux"), true);
});

const needsContextReply = (turnId: string, requests: object[]): string =>
  JSON.stringify({
    protocol: "webilot/1",
    kind: "response",
    turnId,
    status: "needs_context",
    summary: "looking around",
    actions: [{ type: "request_context", requests }],
    continuation: null,
  });

test("an accepted reply reaches the transcript at once; its searches run after and report on the stream", async () => {
  const root = await repository({ "a.txt": "needle one\n", "b.txt": "needle two\n" });
  try {
    await withHost(async (host) => {
      const api = client(host);
      const { id } = await api.open(root);
      const events = await subscribe(host, id);
      const sent = await api.command(id, { type: "send", text: "find it", confirmed: true });
      assert.ok(sent.ok && sent.copy);
      const { turnId } = JSON.parse(sent.copy) as { turnId: string };
      const held = await holdSearches(host, id);
      const accepted = await api.command(id, {
        type: "accept",
        raw: needsContextReply(turnId, [
          { ask: "search", query: "needle", reason: "where" },
          { ask: "search", query: "absent-text", reason: "is it there" },
          { ask: "file", path: "b.txt", reason: "read it" },
        ]),
      });
      // The answer came back while every search is still held: accepting did not wait for them.
      assert.ok(accepted.ok && accepted.accepted, JSON.stringify(accepted));
      assert.match(accepted.notice?.text ?? "", /Reply accepted for .*Running 2 searches locally/);
      // The reply is already in the transcript the stream delivered, its searches still unrun.
      const shown = await events.state((state) =>
        state.transcript.some((turn) => turn.turnId === turnId && turn.model !== undefined),
      );
      assert.ok(shown.pendingAsks.filter((ask) => ask.kind === "search").every((ask) => !ask.hits));
      assert.equal(shown.busy, true, "the background searches mark the chat busy");
      assert.ok(held.started <= 1, "searches run one queued step at a time");
      // Reading still answers while a search is held: queries do not wait behind the queue.
      const files = await api.query<{ total: number }>(id, { type: "files", query: "b.txt" });
      assert.ok(files.total >= 1);
      held.release();
      const done = await events.notice(/Ran 2 searches locally \(2 hits\)/);
      assert.equal(done.tone, "ok");
      const searchesOf = (state: ChatState) =>
        state.pendingAsks.filter((ask) => ask.kind === "search");
      const landed = await events.state(
        (state) =>
          !state.busy &&
          searchesOf(state).length === 2 &&
          searchesOf(state).every((ask) => ask.hits),
      );
      assert.deepEqual(
        landed.pendingAsks.map((ask) => [ask.kind, ask.hits?.length]),
        [
          ["search", 2],
          ["search", 0],
          ["file", undefined],
        ],
      );
      events.close();
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a command sent while searches run waits for one search, not all of them", async () => {
  const root = await repository({ "a.txt": "needle one\n", "b.txt": "x\n" });
  try {
    await withHost(async (host) => {
      const api = client(host);
      const { id } = await api.open(root);
      const events = await subscribe(host, id);
      const sent = await api.command(id, { type: "send", text: "find it", confirmed: true });
      const { turnId } = JSON.parse(sent.copy!) as { turnId: string };
      const held = await holdSearches(host, id);
      await api.command(id, {
        type: "accept",
        raw: needsContextReply(turnId, [
          { ask: "search", query: "needle", reason: "1" },
          { ask: "search", query: "one", reason: "2" },
          { ask: "file", path: "b.txt", reason: "3" },
        ]),
      });
      // Granting the file ask while the searches are held: it queues behind the first search.
      const granting = api.command(id, { type: "grantAsk", id: `${turnId}.0.2` });
      held.release();
      const granted = await granting;
      assert.ok(granted.ok, JSON.stringify(granted));
      await events.notice(/Ran 2 searches locally/);
      const state = await api.state(id);
      assert.deepEqual(
        state.chips.map((chip) => chip.label),
        ["b.txt"],
      );
      events.close();
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a file ask past EOF is granted as what exists, and the next request tells the model", async () => {
  const root = await repository({ "a.txt": "only\n", "b.txt": "l1\nl2\nl3\n" });
  try {
    await withHost(async (host) => {
      const api = client(host);
      const { id } = await api.open(root);
      const sent = await api.command(id, { type: "send", text: "read", confirmed: true });
      const { turnId } = JSON.parse(sent.copy!) as { turnId: string };
      const accepted = await api.command(id, {
        type: "accept",
        raw: needsContextReply(turnId, [
          { ask: "file", path: "b.txt", start: 2, end: 400, reason: "the rest" },
          { ask: "file", path: "a.txt", start: 30, end: 31, reason: "a guess" },
        ]),
      });
      assert.ok(accepted.ok, JSON.stringify(accepted));
      const granted = await api.command(id, { type: "grantAllAsks" });
      assert.ok(granted.ok, JSON.stringify(granted));
      assert.equal(granted.notice?.tone, "ok");
      assert.match(granted.notice?.text ?? "", /Granted 2 file ask/);
      assert.match(
        granted.notice?.text ?? "",
        /b\.txt:2-400 runs past the end of the file, so b\.txt:2-3 was attached/,
      );
      assert.match(granted.notice?.text ?? "", /a\.txt:30-31 .* a\.txt:1 was attached/);
      const state = await api.state(id);
      assert.deepEqual(
        state.chips.map((chip) => chip.label),
        ["b.txt:2-3", "a.txt:1"],
      );
      const next = await api.command(id, { type: "send", text: "go on", confirmed: true });
      assert.ok(next.ok && next.copy);
      const request = JSON.parse(next.copy) as {
        context: { label: string; content: string }[];
      };
      const labels = request.context.map((item) => item.label);
      assert.ok(labels.includes("b.txt:2-3") && labels.includes("a.txt:1"), labels.join(", "));
      const told = request.context.filter((item) => item.label.startsWith("ask-fitted:"));
      assert.equal(told.length, 2);
      assert.match(told[0]!.content, /You asked for b\.txt:2-400/);
      assert.match(
        request.context.find((item) => item.label === "b.txt:2-3")!.content,
        /^l2\nl3\n\[\[webilot:eof final-newline-present\]\]$/,
      );
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
