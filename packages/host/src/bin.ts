#!/usr/bin/env node
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "./server.js";

interface Arguments {
  repository: string;
  host: string;
  port: number;
  open: boolean;
  allowCommands: boolean;
  skillRoots: string[];
  tokenFile?: string;
  maxOutputTokens?: number;
}

const usage = `Usage:
  webilot-web [repository] [--port <n>] [--host <127.0.0.1|::1>] [--open]
    [--skill-files <directory,...>] [--allow-commands] [--token-file <path>]
    [--max-output-tokens <n>]

The repository defaults to the current working directory.
Serves the local web console on loopback only. Starting the server creates no session and
locks nothing; a session is created or resumed by an explicit action in the console.
--max-output-tokens (default 16000) is the response budget stated in the request; a longer
reply is still accepted, with a warning.
--allow-commands enables POST /api/asks/:id/run against the allowlist in
\${XDG_CONFIG_HOME:-~/.config}/webilot/commands.json. Webilot does not sandbox: an approved
command runs with your privileges in the repository root and can read the whole repository.`;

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
    host: "127.0.0.1",
    port: 4319,
    open: false,
    allowCommands: false,
    skillRoots: [],
  };
  const take = (flag: string): string => {
    const value = argv.shift();
    if (!value) throw new Error(`${flag} requires a value\n${usage}`);
    return value;
  };
  while (argv.length) {
    const flag = argv.shift()!;
    if (flag === "--port") {
      const port = Number(take(flag));
      if (!Number.isSafeInteger(port) || port < 0 || port > 65535)
        throw new Error(`--port must be 0-65535\n${usage}`);
      parsed.port = port;
    } else if (flag === "--host") {
      const host = take(flag);
      // Refused here as well as in createServer so the message names the flag the operator typed.
      if (host !== "127.0.0.1" && host !== "::1")
        throw new Error(`--host accepts only 127.0.0.1 or ::1\n${usage}`);
      parsed.host = host;
    } else if (flag === "--open") parsed.open = true;
    else if (flag === "--allow-commands") parsed.allowCommands = true;
    else if (flag === "--skill-files")
      parsed.skillRoots.push(...values(take(flag)).map((path) => resolve(path)));
    else if (flag === "--token-file") parsed.tokenFile = resolve(take(flag));
    else if (flag === "--max-output-tokens") {
      const budget = Number(take(flag));
      if (!Number.isSafeInteger(budget) || budget < 1)
        throw new Error(`--max-output-tokens must be a positive whole number\n${usage}`);
      parsed.maxOutputTokens = budget;
    } else if (flag === "--help" || flag === "-h") throw new Error(usage);
    else throw new Error(`Unknown option: ${flag}\n${usage}`);
  }
  return parsed;
}

/** An argument vector, never a shell string, and a missing opener is not a failure. */
function openBrowser(url: string): void {
  const argv =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", "", url]
        : ["xdg-open", url];
  try {
    const child = spawn(argv[0]!, argv.slice(1), {
      stdio: "ignore",
      detached: true,
      windowsHide: true,
    });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    /* the URL is already on stdout */
  }
}

/**
 * Exclusive creation, because a mode passed to a write is honoured only when the file is
 * created: writing to a path a local attacker pre-created 0666 would leave the bearer token
 * that authorizes `git apply` into this worktree world-readable. An existing file is refused
 * rather than repaired — the operator removes it and knows why.
 */
async function writeToken(path: string, token: string): Promise<void> {
  const handle = await open(path, "wx", 0o600).catch((e: unknown) => {
    const error = e as NodeJS.ErrnoException;
    throw new Error(
      error.code === "EEXIST"
        ? `--token-file ${path} already exists; remove it rather than trust its permissions`
        : `Cannot create --token-file ${path} with owner-only permissions: ${error.message}`,
    );
  });
  try {
    await handle.writeFile(`${token}\n`);
  } finally {
    await handle.close();
  }
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const args = parseArguments([...argv]);
  const server = await createServer({
    repository: args.repository,
    host: args.host,
    port: args.port,
    allowCommands: args.allowCommands,
    skillRoots: args.skillRoots,
    ...(args.maxOutputTokens === undefined ? {} : { maxOutputTokens: args.maxOutputTokens }),
    onExit: () => process.exit(0),
  });
  // Covers every remaining exit path, so a session is never left holding a lock that only
  // manual removal can clear.
  process.on("exit", () => server.releaseSync());
  let stopping = false;
  const stop = (code: number) => () => {
    // A second signal during the graceful window would otherwise reach Node's default handler,
    // which terminates without running the exit handler above and strands writer.lock into a
    // recovery that is deliberately manual.
    if (stopping) {
      server.releaseSync();
      process.exit(code);
    }
    stopping = true;
    void server.close(`received signal, exiting with ${code}`).finally(() => process.exit(code));
  };
  process.on("SIGINT", stop(130));
  process.on("SIGTERM", stop(143));
  process.on("SIGHUP", stop(129));
  if (args.tokenFile)
    // A token that could not be secured is never left serving: the process stops with the reason.
    await writeToken(args.tokenFile, server.token).catch(async (e: unknown) => {
      await server.close("the token file could not be secured");
      throw e;
    });
  process.stdout.write(`webilot-web ${server.url}\n`);
  if (args.open) openBrowser(server.url);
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
    process.stderr.write(`webilot-web: ${(error as Error).message}\n`);
    process.exitCode = 1;
  });
