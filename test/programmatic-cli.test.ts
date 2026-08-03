import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { Writable } from "node:stream";
import { parseSelection } from "../packages/core/src/context.js";
import { isMainModule, main, parseArguments } from "../packages/cli/src/bin.js";
import { createWebilot } from "../packages/infra/src/webilot.js";

// These run the real composition root, which stores sessions under the operator's home
// directory. Without this the suite would write into the developer's own ~/.webilot.
process.env.WEBILOT_HOME = join(tmpdir(), "webilot-test-home");

function collector(): { stream: Writable; text: () => string } {
  const chunks: string[] = [];
  return {
    stream: new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        callback();
      },
    }),
    text: () => chunks.join(""),
  };
}

test("CLI recognizes execution through a package-manager symlink", async () => {
  const root = await mkdtemp(join(tmpdir(), "webilot-cli-link-"));
  try {
    const target = join(root, "bin.js");
    const link = join(root, "webilot");
    await writeFile(target, "");
    await symlink(target, link);
    assert.equal(isMainModule(link, pathToFileURL(target).href), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("programmatic inputs create fresh sessions and complete requests", async () => {
  const root = await mkdtemp(join(tmpdir(), "webilot-cli-"));
  const skills = await mkdtemp(join(tmpdir(), "webilot-skills-"));
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  try {
    git("init", "-q");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Test");
    await writeFile(join(root, "README.md"), "one\ntwo\nthree\n");
    await mkdir(join(skills, "Implementer"));
    await writeFile(join(skills, "Implementer", "SKILL.md"), "Do exact work.\n");
    git("add", "README.md");
    git("commit", "-qm", "initial");
    const args = parseArguments([
      root,
      "--session",
      "session 1",
      "--task",
      "Fix this issue",
      "--template",
      "implementer",
      "--context",
      "README.md:2-3",
      "--skill-files",
      skills,
      "--skills",
      "implementer",
    ]);
    const build = async () => {
      const engine = await createWebilot(args.repository, {
        ...(args.session ? { sessionName: args.session } : {}),
        skillRoots: args.skillRoots,
      });
      try {
        await engine.setTask(args.task!);
        if (args.template) await engine.setTemplate(args.template);
        for (const item of args.context) await engine.addSelection(parseSelection(item));
        for (const skill of args.skills) await engine.addSkill(skill);
        return await engine.buildRequest();
      } finally {
        await engine.store.release();
      }
    };
    const one = (await build()).request;
    const two = (await build()).request;
    assert.notEqual(one.sessionId, two.sessionId);
    assert.equal(one.task, "Fix this issue");
    assert.deepEqual(
      one.context.map((item) => item.label),
      ["system:operator", "skill:Implementer", "README.md:2-3"],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(skills, { recursive: true, force: true });
  }
});

test("an omitted context item is reported on stderr, never silently dropped", async () => {
  const root = await mkdtemp(join(tmpdir(), "webilot-cli-omit-"));
  const skills = await mkdtemp(join(tmpdir(), "webilot-skills-omit-"));
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  try {
    git("init", "-q");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Test");
    await writeFile(join(root, "small.txt"), "one\n");
    git("add", "small.txt");
    git("commit", "-qm", "initial");
    await mkdir(join(skills, "Huge"));
    await writeFile(join(skills, "Huge", "SKILL.md"), "sentence ".repeat(60000));
    const out = collector();
    const err = collector();
    await main(
      [
        root,
        "--task",
        "Fix this",
        "--context",
        "small.txt",
        "--skill-files",
        skills,
        "--skills",
        "Huge",
      ],
      { stdout: out.stream, stderr: err.stream },
    );
    const request = JSON.parse(out.text()) as { context: Array<{ label: string }> };
    assert.deepEqual(
      request.context.map((item) => item.label),
      ["system:operator", "small.txt"],
    );
    assert.match(err.text(), /Omitted whole context item: skill:Huge/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(skills, { recursive: true, force: true });
  }
});

test("template arguments reject inherited object keys", () => {
  for (const value of ["constructor", "toString", "valueOf"])
    assert.throws(() => parseArguments(["/repo", "--template", value]), /Unknown template/);
  assert.equal(parseArguments(["/repo", "--template", "implementer"]).template, "implement");
});

test("an omitted repository is the current working directory", () => {
  assert.equal(parseArguments([]).repository, process.cwd());
  assert.equal(parseArguments(["--allow-commands"]).repository, process.cwd());
  assert.equal(parseArguments(["--allow-commands"]).allowCommands, true);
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
