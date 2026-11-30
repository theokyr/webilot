/**
 * End to end through the extension's own transport: a HostLink that must first replace a host
 * left running from the previous protocol, then attach files the way the editor and explorer
 * gestures do — straight to the followed chat, leaving the host to decide source or reference.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { alive, call, HOST_PROTOCOL, readRecord } from "@webilot/host/discovery";
import { HostLink } from "../host-link.js";

const HOST_BIN = resolve(import.meta.dirname, "../../../../packages/host/src/bin.ts");

async function repository(dir: string, text: string): Promise<void> {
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

/** A host from the build before references: same command set, previous protocol number. */
function staleHost(home: string, protocol: string) {
  return spawn(
    process.execPath,
    [
      "-e",
      `const http=require("http"),fs=require("fs"),p=require("path");
       const s=http.createServer((q,r)=>{r.setHeader("content-type","application/json");
         if(q.url==="/api/shutdown"){r.end("{}");setTimeout(()=>process.exit(0),50);return;}
         r.end(JSON.stringify({protocol:${JSON.stringify(protocol)},pid:process.pid}));});
       s.listen(0,"127.0.0.1",()=>fs.writeFileSync(p.join(process.argv[1],"host.json"),
         JSON.stringify({protocol:${JSON.stringify(protocol)},port:s.address().port,token:"x",pid:process.pid,startedAt:"then"})));`,
      home,
    ],
    { stdio: "ignore" },
  );
}

test("the extension replaces a stale host and attaches from a same-named checkout without a switch", async () => {
  const base = await mkdtemp(join(tmpdir(), "webilot-vsc-e2e-"));
  const home = join(base, "home");
  const mine = join(base, "work", "Project");
  const twin = join(base, "clones", "Project");
  // Exactly what a host built before references advertises: the command set did not change,
  // only the meaning of attach, so only the hand-bumped number tells the two apart.
  const previous = `3:${HOST_PROTOCOL.split(":")[1]}`;
  const saved = process.env.WEBILOT_HOME;
  process.env.WEBILOT_HOME = home;
  await mkdir(home);
  await repository(mine, "mine\n");
  await repository(twin, "twin\n");
  await symlink(mine, join(base, "alias"));
  const stale = staleHost(home, previous);
  try {
    for (let i = 0; i < 50 && !(await readRecord(home)); i++)
      await new Promise((settle) => setTimeout(settle, 50));
    assert.notEqual(previous, HOST_PROTOCOL);

    const replaced: number[] = [];
    const link = new HostLink(
      [process.execPath, "--conditions=source", "--import", "tsx", HOST_BIN],
      { ...process.env, WEBILOT_HOME: home, XDG_CONFIG_HOME: join(base, "config") },
    );
    link.replaced = (old) => replaced.push(old.pid);

    // What the controller follows, then what its attach gestures send: the file path, as is.
    const repo = await link.open(mine);
    assert.deepEqual(replaced, [stale.pid], "the previous protocol's host is replaced");
    assert.equal(alive(stale.pid!), false);
    assert.equal(repo.name, "Project");

    const fromTwin = await link.command(repo.id, { type: "attach", paths: [join(twin, "a.txt")] });
    assert.ok(fromTwin.ok, JSON.stringify(fromTwin));
    assert.match(fromTwin.notice?.text ?? "", /read-only reference/);
    assert.doesNotMatch(JSON.stringify(fromTwin), /anchored to|belongs to/);

    const lines = await link.command(repo.id, {
      type: "attach",
      paths: [join(base, "alias", "a.txt")],
      range: { start: 1, end: 1 },
    });
    assert.ok(lines.ok, JSON.stringify(lines));
    assert.doesNotMatch(lines.notice?.text ?? "", /reference/);

    const record = (await readRecord(home))!;
    const state = JSON.parse((await call(record, "GET", `/api/r/${repo.id}/state`)).body) as {
      chips: { label: string }[];
    };
    assert.deepEqual(
      state.chips.map((chip) => chip.label),
      ["a.txt:1", `↗ ${join(twin, "a.txt")}`],
    );
  } finally {
    stale.kill();
    const record = await readRecord(home);
    if (record && record.pid !== stale.pid)
      await call(record, "POST", "/api/shutdown", {}).catch(() => undefined);
    if (saved === undefined) delete process.env.WEBILOT_HOME;
    else process.env.WEBILOT_HOME = saved;
    await new Promise((settle) => setTimeout(settle, 300));
    await rm(base, { recursive: true, force: true });
  }
});
