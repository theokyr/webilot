#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { removeRecordSync, writeRecord } from "./discovery.js";
import { createHost, HOST_PROTOCOL } from "./server.js";

const usage = `Usage:
  webilot-host [--port <n>] [--ui <directory>] [--idle-minutes <n>]
    [--skill-files <directory,...>] [--max-output-tokens <n>]

Serves every repository's Webilot chat on loopback to the browser console and VS Code, and records
its port and token in \${WEBILOT_HOME:-~/.webilot}/host.json (owner-only). Clients start it on
demand; it exits after --idle-minutes (default 30, 0 never) with no client attached.`;

export interface HostArguments {
  port: number;
  ui?: string;
  idleMinutes: number;
  skillRoots: string[];
  maxOutputTokens?: number;
}

export function parseArguments(argv: string[]): HostArguments {
  const parsed: HostArguments = { port: 0, idleMinutes: 30, skillRoots: [] };
  const take = (flag: string): string => {
    const value = argv.shift();
    if (!value) throw new Error(`${flag} requires a value\n${usage}`);
    return value;
  };
  const whole = (flag: string, min: number): number => {
    const value = Number(take(flag));
    if (!Number.isSafeInteger(value) || value < min)
      throw new Error(`${flag} must be a whole number of at least ${min}\n${usage}`);
    return value;
  };
  while (argv.length) {
    const flag = argv.shift()!;
    if (flag === "--port") parsed.port = whole(flag, 0);
    else if (flag === "--ui") parsed.ui = resolve(take(flag));
    else if (flag === "--idle-minutes") parsed.idleMinutes = whole(flag, 0);
    else if (flag === "--skill-files")
      parsed.skillRoots.push(
        ...take(flag)
          .split(",")
          .filter(Boolean)
          .map((path) => resolve(path)),
      );
    else if (flag === "--max-output-tokens") parsed.maxOutputTokens = whole(flag, 1);
    else if (flag === "--help" || flag === "-h") throw new Error(usage);
    else throw new Error(`Unknown option: ${flag}\n${usage}`);
  }
  return parsed;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const args = parseArguments([...argv]);
  const host = await createHost({
    port: args.port,
    ...(args.ui ? { uiRoot: args.ui } : {}),
    idleMs: args.idleMinutes * 60000,
    skillRoots: args.skillRoots,
    ...(args.maxOutputTokens === undefined ? {} : { maxOutputTokens: args.maxOutputTokens }),
    onExit: () => process.exit(0),
  });
  try {
    await writeRecord({
      protocol: HOST_PROTOCOL,
      port: host.port,
      token: host.token,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    });
  } catch (e) {
    await host.close("another host is already running");
    throw e;
  }
  // Covers every remaining exit path, so no session is left holding a lock only manual removal clears.
  process.on("exit", () => {
    host.releaseSync();
    removeRecordSync(process.pid);
  });
  let stopping = false;
  const stop = (code: number) => () => {
    if (stopping) {
      host.releaseSync();
      process.exit(code);
    }
    stopping = true;
    void host.close(`received signal, exiting with ${code}`).finally(() => process.exit(code));
  };
  process.on("SIGINT", stop(130));
  process.on("SIGTERM", stop(143));
  process.on("SIGHUP", stop(129));
  process.stdout.write(`webilot-host ${host.url} (pid ${process.pid})\n`);
}

export function isMainModule(argvPath: string | undefined, moduleUrl: string): boolean {
  if (!argvPath) return false;
  try {
    return realpathSync(resolve(argvPath)) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return resolve(argvPath) === fileURLToPath(moduleUrl);
  }
}

// Bundled into a CommonJS file for the VS Code extension, import.meta.url is empty; the bundle
// then sets WEBILOT_HOST_MAIN to say it is the entry point.
if (process.env.WEBILOT_HOST_MAIN === "1" || isMainModule(process.argv[1], import.meta.url))
  main().catch((error) => {
    process.stderr.write(`webilot-host: ${(error as Error).message}\n`);
    process.exitCode = 1;
  });
