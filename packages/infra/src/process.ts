import { spawn } from "node:child_process";
import type { Readable } from "node:stream";

export interface RunOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  timedOut: boolean;
}

interface Sink {
  chunks: Buffer[];
  bytes: number;
  truncated: boolean;
}

function drain(stream: Readable, maxBytes: number): Sink {
  const sink: Sink = { chunks: [], bytes: 0, truncated: false };
  stream.on("data", (chunk: Buffer) => {
    const room = maxBytes - sink.bytes;
    if (room <= 0) {
      sink.truncated = true;
      return;
    }
    if (chunk.length > room) {
      sink.chunks.push(chunk.subarray(0, room));
      sink.bytes = maxBytes;
      sink.truncated = true;
    } else {
      sink.chunks.push(chunk);
      sink.bytes += chunk.length;
    }
  });
  return sink;
}

export async function run(argv: string[], opts: RunOptions): Promise<RunResult> {
  const [program, ...args] = argv;
  if (!program) throw new Error("Cannot run an empty argument vector");
  const started = Date.now();
  return new Promise((settle, reject) => {
    const child = spawn(program, args, {
      shell: false,
      cwd: opts.cwd,
      // Constructed, never inherited: a deny-list of environment variables loses to the next
      // credential name someone invents. stdin is /dev/null so nothing can prompt and hang.
      env: opts.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = drain(child.stdout, opts.maxBytes);
    const err = drain(child.stderr, opts.maxBytes);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`Cannot run ${program}: ${e.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      settle({
        code: code ?? -1,
        stdout: Buffer.concat(out.chunks).toString("utf8"),
        stderr: Buffer.concat(err.chunks).toString("utf8"),
        truncated: out.truncated || err.truncated,
        durationMs: Date.now() - started,
        timedOut,
      });
    });
  });
}

export const processRunner = {
  run(
    root: string,
    argv: string[],
    env: Record<string, string>,
    timeoutMs: number,
    maxBytes: number,
  ): Promise<RunResult> {
    return run(argv, { cwd: root, env, timeoutMs, maxBytes });
  },
};
