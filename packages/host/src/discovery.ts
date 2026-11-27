import { spawn } from "node:child_process";
import { readFileSync, unlinkSync } from "node:fs";
import { request } from "node:http";
import { mkdir, open, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * How clients find the host: one owner-only file in the Webilot home naming its port, token, and
 * process. A client that finds no live host of its protocol starts one and waits for this file.
 */
/** Bumped whenever a client of an older host could misread this one. */
export const HOST_PROTOCOL = 2;

export interface HostRecord {
  protocol: number;
  port: number;
  token: string;
  pid: number;
  startedAt: string;
}

export const webilotHome = (): string => process.env.WEBILOT_HOME || join(homedir(), ".webilot");
export const recordPath = (home = webilotHome()): string => join(home, "host.json");

export async function readRecord(home?: string): Promise<HostRecord | undefined> {
  try {
    const value = JSON.parse(await readFile(recordPath(home), "utf8")) as HostRecord;
    return typeof value.port === "number" && typeof value.token === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Exclusive creation, because a mode passed to a write is honoured only when the file is created:
 * a pre-created world-readable file would leave a token that authorizes `git apply` readable by
 * anyone. A stale record is removed first only when its process is gone.
 */
export async function writeRecord(record: HostRecord, home?: string): Promise<void> {
  const path = recordPath(home);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const held = await readRecord(home);
  if (held && held.pid !== record.pid && alive(held.pid))
    throw new Error(
      `Another Webilot host (pid ${held.pid}) is already serving on port ${held.port}`,
    );
  await rm(path, { force: true });
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`);
  } finally {
    await handle.close();
  }
}

export async function removeRecord(pid: number, home?: string): Promise<void> {
  const held = await readRecord(home);
  if (held?.pid === pid) await rm(recordPath(home), { force: true });
}

/** For exit handlers, which cannot wait: removes the record only if it is still this process's. */
export function removeRecordSync(pid: number, home?: string): void {
  try {
    const held = JSON.parse(readFileSync(recordPath(home), "utf8")) as HostRecord;
    if (held.pid === pid) unlinkSync(recordPath(home));
  } catch {
    /* already gone, or never ours */
  }
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface HostResponse {
  status: number;
  body: string;
}

/** One request to the host, as a same-origin client: the Origin it would send from its own page. */
export function call(
  record: Pick<HostRecord, "port" | "token">,
  method: "GET" | "POST",
  path: string,
  payload?: unknown,
  timeoutMs = 120000,
): Promise<HostResponse> {
  const origin = `http://127.0.0.1:${record.port}`;
  const data = payload === undefined ? undefined : JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: record.port,
        method,
        path,
        timeout: timeoutMs,
        headers: {
          authorization: `Bearer ${record.token}`,
          origin,
          ...(data === undefined
            ? {}
            : { "content-type": "application/json", "content-length": Buffer.byteLength(data) }),
        },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("timeout", () => req.destroy(new Error("The Webilot host did not answer in time")));
    req.on("error", reject);
    req.end(data);
  });
}

export async function healthy(record: HostRecord, protocol: number): Promise<boolean> {
  if (!alive(record.pid)) return false;
  try {
    const reply = await call(record, "GET", "/api/health", undefined, 3000);
    return (
      reply.status === 200 &&
      (JSON.parse(reply.body) as { protocol?: number }).protocol === protocol
    );
  } catch {
    return false;
  }
}

export interface EnsureOptions {
  protocol: number;
  /** argv that starts a host process in the background, e.g. [process.execPath, "host.cjs"]. */
  command: string[];
  env?: NodeJS.ProcessEnv;
  home?: string;
  timeoutMs?: number;
}

/**
 * The live host of this protocol, started when there is none. A host of another protocol is
 * asked to stop first, so a newer client never talks to an older host it might misread.
 */
export async function ensureHost(options: EnsureOptions): Promise<HostRecord> {
  const held = await readRecord(options.home);
  if (held && (await healthy(held, options.protocol))) return held;
  if (held && alive(held.pid))
    await call(held, "POST", "/api/shutdown", {}, 3000).catch(() => undefined);
  const [program, ...args] = options.command;
  const child = spawn(program!, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      ...options.env,
      ...(options.home ? { WEBILOT_HOME: options.home } : {}),
    },
  });
  child.unref();
  const deadline = Date.now() + (options.timeoutMs ?? 15000);
  while (Date.now() < deadline) {
    await new Promise((settle) => setTimeout(settle, 150));
    const record = await readRecord(options.home);
    if (record && record.pid === child.pid && (await healthy(record, options.protocol)))
      return record;
  }
  throw new Error("The Webilot host did not start in time");
}
