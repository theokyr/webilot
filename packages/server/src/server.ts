import { randomBytes } from "node:crypto";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMMAND_ALLOWLIST_FILE,
  commandAllowlistFor,
  type CommandAllowlist,
  type Engine,
} from "@webilot/core";
import { createWebilot, inspectRepository, processRunner, SessionStore } from "@webilot/infra";
import { Api, routes } from "./api.js";
import { guard, MAX_BODY, SECURITY_HEADERS } from "./guard.js";
import { ApiError, errorBody, json, match, type Reply, type Route } from "./router.js";
import { serveStatic } from "./static.js";
import { Stream } from "./stream.js";

export interface ServerOptions {
  repository: string;
  /** Loopback only. Anything else is refused, not silently widened. */
  host?: string;
  port?: number;
  token?: string;
  allowCommands?: boolean;
  skillRoots?: string[];
  /** The response budget stated in each request. Default 16000; an overrun warns, never refuses. */
  maxOutputTokens?: number;
  webRoot?: string;
  /** Called after a shutdown initiated from POST /api/shutdown has completed. */
  onExit?: () => void;
}

export interface WebServer {
  /** `http://127.0.0.1:<port>/#t=<token>` — the token rides in the fragment, never the query. */
  url: string;
  port: number;
  token: string;
  engine: Engine;
  close(reason: string): Promise<void>;
  releaseSync(): void;
}

async function allowlistFor(repositoryRoot: string): Promise<string[][]> {
  // Outside the repository, always: a repository-controlled allowlist is chosen by whoever
  // wrote the repository, and this one gates process execution.
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  const path = join(base, COMMAND_ALLOWLIST_FILE);
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as CommandAllowlist;
    return commandAllowlistFor(parsed, repositoryRoot);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`Cannot read the command allowlist at ${path}: ${(e as Error).message}`);
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    bytes += buffer.length;
    if (bytes > MAX_BODY)
      throw new ApiError(413, "payload-too-large", `Request body exceeds the ${MAX_BODY}-byte cap`);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function fail(error: unknown): Reply {
  if (error instanceof ApiError) return json(error.status, errorBody(error));
  // The engine's own sentence names the trust boundary that refused; rewording it would cost
  // the operator the only precise description of what happened.
  return json(400, {
    code: "engine",
    message: error instanceof Error ? error.message : String(error),
  });
}

function send(req: IncomingMessage, res: ServerResponse, reply: Reply): void {
  // A body past the cap is still arriving. Flush the 413 first so the operator sees a status
  // rather than a connection reset, then drop the socket.
  if (reply.status === 413) res.on("finish", () => req.destroy());
  res.writeHead(reply.status, {
    "content-type": reply.type,
    "content-length": Buffer.byteLength(reply.body),
    ...SECURITY_HEADERS,
    ...reply.headers,
  });
  if (req.method === "HEAD") res.end();
  else res.end(reply.body);
}

export async function createServer(options: ServerOptions): Promise<WebServer> {
  const host = options.host ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "::1")
    throw new Error("Refusing to bind anything but loopback: --host accepts 127.0.0.1 or ::1");
  const repo = await inspectRepository(resolve(options.repository));
  const commandAllowlist = await allowlistFor(repo.root);
  // open:false is the whole point of the flag: a server restart must not create and lock a
  // session. Exactly one session is locked per process, and only after an explicit operator act.
  const engine = await createWebilot(repo.root, {
    open: false,
    skillRoots: options.skillRoots ?? [],
    commandAllowlist,
    allowCommands: options.allowCommands === true,
    ...(options.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.maxOutputTokens }),
    runner: processRunner,
  });
  const token = options.token ?? randomBytes(32).toString("base64url");
  const webRoot = options.webRoot ?? fileURLToPath(new URL("../../web/", import.meta.url));
  const stream = new Stream();
  // Constructed for its path layout alone; it never acquires a lock. The engine owns the only
  // store that writes, so the server does not derive the on-disk session layout itself.
  const layout = new SessionStore(repo.root);
  const api = new Api({
    engine,
    repo,
    stream,
    sessionDir: (sessionId) => layout.dir(sessionId),
    commandsEnabled: options.allowCommands === true,
    shutdown: (reason) => {
      void close(reason).then(() => options.onExit?.());
    },
  });
  await api.start();
  const table: Route[] = routes(api);

  const http = createHttpServer((req, res) => {
    void handle(req, res);
  });
  http.on("clientError", (_error, socket) => socket.destroy());

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method === "HEAD" ? "GET" : (req.method ?? "GET");
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${host === "::1" ? "[::1]" : host}:${api.port}`);
    } catch {
      return send(
        req,
        res,
        json(400, { code: "bad-request", message: "Malformed request target" }),
      );
    }
    try {
      const denied = guard(req, url, { port: api.port, token });
      if (denied) return send(req, res, denied);
      if (method === "GET" && !url.pathname.startsWith("/api/")) {
        const asset = await serveStatic(webRoot, url.pathname);
        return send(
          req,
          res,
          asset ?? json(404, { code: "not-found", message: `No such resource: ${url.pathname}` }),
        );
      }
      const found = match(table, method, url.pathname);
      if (typeof found === "number")
        return send(
          req,
          res,
          json(found, {
            code: found === 405 ? "method-not-allowed" : "not-found",
            message: `No such resource: ${method} ${url.pathname}`,
          }),
        );
      let parsed: unknown;
      if (method === "POST") {
        const raw = await readBody(req);
        try {
          parsed = raw ? JSON.parse(raw) : undefined;
        } catch {
          return send(
            req,
            res,
            json(400, { code: "bad-request", message: "Request body is not valid JSON" }),
          );
        }
      }
      const reply = await found.route.handler({
        req,
        res,
        url,
        params: found.params,
        body: parsed,
      });
      if (reply) send(req, res, reply);
    } catch (e) {
      if (res.headersSent) res.end();
      else send(req, res, fail(e));
    }
  }

  let closing: Promise<void> | undefined;
  function close(reason: string): Promise<void> {
    if (closing) return closing;
    const hard = setTimeout(() => process.exit(1), 2000);
    hard.unref();
    closing = (async () => {
      try {
        const done = new Promise<void>((settle) => http.close(() => settle()));
        await stream.end(reason);
        // Ending the SSE responses is not enough. Their sockets stay open, keep the event loop
        // alive, and close() never resolves; the process is then killed hard and writer.lock is
        // stranded into the deliberately manual recovery of docs/SPEC.md:311. This one call is
        // the difference between a clean stop and a session only the operator can unlock.
        http.closeAllConnections();
        await done;
        await engine.store.release();
      } finally {
        clearTimeout(hard);
      }
    })();
    return closing;
  }

  await new Promise<void>((settle, reject) => {
    http.once("error", (e: NodeJS.ErrnoException) =>
      reject(
        e.code === "EADDRINUSE"
          ? new Error(
              `Port ${options.port ?? 4319} on ${host} is already in use, most likely by another webilot-web for this repository. Stop it or pass --port <n>; the port is never chosen for you.`,
            )
          : e,
      ),
    );
    http.listen({ host, port: options.port ?? 4319, exclusive: true }, () => settle());
  });
  const address = http.address();
  api.port = typeof address === "object" && address ? address.port : (options.port ?? 4319);
  const authority = host === "::1" ? `[::1]:${api.port}` : `${host}:${api.port}`;
  return {
    url: `http://${authority}/#t=${token}`,
    port: api.port,
    token,
    engine,
    close,
    releaseSync: () => engine.store.releaseSync(),
  };
}
