#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { stdin } from "node:process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMMAND_ALLOWLIST_FILE,
  commandAllowlistFor,
  parseSelection,
  templates,
  type CommandAllowlist,
} from "@webilot/core";
import type { TemplateId } from "@webilot/domain";
import { createWebilot, inspectRepository } from "@webilot/infra";
import { call, consoleUrl, ensureHost, HOST_PROTOCOL } from "@webilot/host";
import { spawn } from "node:child_process";

interface Arguments {
  repository: string;
  session?: string;
  resume?: string;
  task?: string;
  template?: TemplateId;
  context: string[];
  skills: string[];
  skillRoots: string[];
  response?: string;
  acceptanceCriteria: string[];
  allowCommands: boolean;
  maxOutputTokens?: number;
  open: boolean;
}

const usage = `Usage:
  webilot [repository] [--resume <name-or-id>] [--no-open]
  webilot [repository] --task <text> [--session <name>] [--template <id>]
    [--context <path[:range],...>] [--skill-files <directory,...>]
    [--skills <name,...>] [--acceptance-criteria <criterion,...>]
    [--response <file|->] [--max-output-tokens <n>]

The repository defaults to the current working directory. Without --task, Webilot starts (or
reuses) its background host, opens the repository's chat — resuming its latest session, or the
one --resume names — and opens the browser console; VS Code windows attach to the same host.
With --task, a fresh session is created unless --resume names one, and the request is written to
stdout. Use --response - to
keep the process open, read a response from stdin, and validate it. --allow-commands offers
the user-configured allowlist and nothing else; every invocation still needs its own approval.
--max-output-tokens (default 16000) is the response budget stated in the request; a longer
reply is still accepted, with a warning.`;

function values(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function parseArguments(argv: string[]): Arguments {
  // A leading pathspec is optional: with none, the invocation is about the directory the
  // operator is standing in. Flags are never consumed as one, so a typo stays an unknown option.
  const repository = !argv[0] || argv[0].startsWith("--") ? process.cwd() : argv.shift()!;
  const parsed: Arguments = {
    repository,
    context: [],
    skills: [],
    skillRoots: [],
    acceptanceCriteria: [],
    allowCommands: false,
    open: true,
  };
  const take = (flag: string): string => {
    const value = argv.shift();
    if (!value) throw new Error(`${flag} requires a value\n${usage}`);
    return value;
  };
  while (argv.length) {
    const flag = argv.shift()!;
    if (flag === "--session") parsed.session = take(flag);
    else if (flag === "--resume") parsed.resume = take(flag);
    else if (flag === "--task") parsed.task = take(flag);
    else if (flag === "--template") {
      const requested = take(flag);
      const value = requested === "implementer" ? "implement" : requested;
      const template = value as TemplateId;
      if (!Object.hasOwn(templates, template)) throw new Error(`Unknown template: ${value}`);
      parsed.template = template;
    } else if (flag === "--context") parsed.context.push(...values(take(flag)));
    else if (flag === "--skills") parsed.skills.push(...values(take(flag)));
    else if (flag === "--skill-files")
      parsed.skillRoots.push(...values(take(flag)).map((path) => resolve(path)));
    else if (flag === "--acceptance-criteria")
      parsed.acceptanceCriteria.push(...values(take(flag)));
    else if (flag === "--response") parsed.response = take(flag);
    else if (flag === "--max-output-tokens") {
      const budget = Number(take(flag));
      if (!Number.isSafeInteger(budget) || budget < 1)
        throw new Error(`--max-output-tokens must be a positive whole number\n${usage}`);
      parsed.maxOutputTokens = budget;
    } else if (flag === "--allow-commands") parsed.allowCommands = true;
    else if (flag === "--no-open") parsed.open = false;
    else if (flag === "--help" || flag === "-h") throw new Error(usage);
    else throw new Error(`Unknown option: ${flag}\n${usage}`);
  }
  if (parsed.session && parsed.resume)
    throw new Error(`--session names a new session and --resume continues one\n${usage}`);
  return parsed;
}

/**
 * Read from the user configuration directory, never from the repository: a repository-controlled
 * allowlist is chosen by whoever wrote the repository. The repository is only inspected once the
 * file has parsed, so the common case of having no allowlist costs nothing.
 */
async function commandAllowlist(repositoryPath: string): Promise<string[][]> {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  let file: CommandAllowlist;
  try {
    file = JSON.parse(
      await readFile(join(base, COMMAND_ALLOWLIST_FILE), "utf8"),
    ) as CommandAllowlist;
  } catch {
    return [];
  }
  const repository = await inspectRepository(resolve(repositoryPath));
  return commandAllowlistFor(file, repository.root);
}

async function readStdin(): Promise<string> {
  let text = "";
  stdin.setEncoding("utf8");
  for await (const chunk of stdin) text += chunk;
  return text;
}

function write(stream: NodeJS.WritableStream, value: string): Promise<void> {
  return new Promise((resolveWrite, reject) => {
    stream.write(value, (error?: Error | null) => (error ? reject(error) : resolveWrite()));
  });
}

export interface MainStreams {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

function openBrowser(url: string): void {
  const [program, ...rest] =
    process.platform === "darwin"
      ? ["open"]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", ""]
        : ["xdg-open"];
  try {
    const child = spawn(program!, [...rest, url], { detached: true, stdio: "ignore" });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    /* the URL is already on stdout */
  }
}

/** The interactive path: attach this repository to the shared host and open its console. */
async function openConsole(args: Arguments, streams: MainStreams): Promise<void> {
  const record = await ensureHost({
    protocol: HOST_PROTOCOL,
    command: [process.execPath, fileURLToPath(new URL("../../host/dist/bin.js", import.meta.url))],
    onReplaced: (old) =>
      void write(
        streams.stderr,
        `webilot: replaced an older host (pid ${old.pid}, started ${old.startedAt}) that spoke another protocol\n`,
      ),
  });
  const opened = await call(record, "POST", "/api/repos/open", { path: resolve(args.repository) });
  if (opened.status !== 200)
    throw new Error((JSON.parse(opened.body) as { message?: string }).message ?? opened.body);
  const repo = JSON.parse(opened.body) as { id: string; name: string };
  if (args.resume) {
    const switched = await call(record, "POST", `/api/r/${repo.id}/command`, {
      command: { type: "switchSession", id: args.resume },
    });
    const result = JSON.parse(switched.body) as { ok: boolean; error?: string; message?: string };
    if (!result.ok) throw new Error(result.error ?? result.message ?? "Could not resume");
  }
  const url = consoleUrl(`http://127.0.0.1:${record.port}/`, record.token, repo.id);
  await write(streams.stdout, `webilot ${repo.name}: ${url}\n`);
  if (args.open) openBrowser(url);
}

export async function main(
  argv = process.argv.slice(2),
  streams: MainStreams = { stdout: process.stdout, stderr: process.stderr },
): Promise<void> {
  const args = parseArguments([...argv]);
  if (!args.task) {
    if (args.context.length || args.skills.length || args.response || args.template)
      throw new Error("--task is required when using programmatic options");
    return openConsole(args, streams);
  }
  const engine = await createWebilot(args.repository, {
    open: false,
    skillRoots: args.skillRoots,
    allowCommands: args.allowCommands,
    commandAllowlist: await commandAllowlist(args.repository),
    ...(args.maxOutputTokens === undefined ? {} : { maxOutputTokens: args.maxOutputTokens }),
  });
  await engine.open(args.resume, args.session);
  const cleanup = async () => engine.store.release();
  // Covers every remaining exit path, including an unhandled throw or stdin EOF,
  // so a session is never left holding a lock that only manual removal can clear.
  process.on("exit", () => engine.store.releaseSync());
  process.once("SIGINT", () => process.exit(130));
  process.once("SIGTERM", () => process.exit(143));
  try {
    await engine.setTask(args.task);
    if (args.template) await engine.setTemplate(args.template);
    if (args.acceptanceCriteria.length) await engine.setCriteria(args.acceptanceCriteria);
    for (const selection of args.context) await engine.addSelection(parseSelection(selection));
    for (const skill of args.skills) await engine.addSkill(skill);
    const built = await engine.buildRequest();
    await write(streams.stdout, built.json);
    // Omission is never silent: stdout stays the request transport, so the
    // projection warnings go to stderr where a script or operator can see them.
    for (const warning of built.warnings) await write(streams.stderr, `webilot: ${warning}\n`);
    if (args.response) {
      const raw =
        args.response === "-" ? await readStdin() : await readFile(resolve(args.response), "utf8");
      const accepted = await engine.receive(raw);
      for (const warning of accepted.warnings) await write(streams.stderr, `webilot: ${warning}\n`);
      await write(
        streams.stderr,
        `${JSON.stringify({ sessionId: engine.state.sessionId, ...accepted })}\n`,
      );
    }
  } finally {
    await cleanup();
  }
}

export function isMainModule(argvPath: string | undefined, moduleUrl: string): boolean {
  if (!argvPath) return false;
  try {
    return realpathSync(resolve(argvPath)) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return resolve(argvPath) === fileURLToPath(moduleUrl);
  }
}

if (isMainModule(process.argv[1], import.meta.url))
  main().catch((error) => {
    process.stderr.write(`webilot: ${(error as Error).message}\n`);
    process.exitCode = 1;
  });
