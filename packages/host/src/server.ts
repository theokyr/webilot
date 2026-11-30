import { randomBytes } from "node:crypto";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { fileURLToPath } from "node:url";
import {
  parseCommand,
  parseQuery,
  Workspace,
  type ChatOptions,
  type ChatService,
} from "@webilot/app";
import { guard, MAX_BODY, SECURITY_HEADERS } from "./guard.js";
import { ApiError, errorBody, json, match, type Reply, type Route } from "./router.js";
import { serveStatic } from "./static.js";
import { Stream } from "./stream.js";

import { HOST_PROTOCOL } from "./discovery.js";
export { HOST_PROTOCOL };

export interface HostOptions extends ChatOptions {
  /** Loopback only. Anything else is refused, not silently widened. */
  host?: string;
  /** 0 (the default) lets the system choose; the chosen port is reported. */
  port?: number;
  token?: string;
  /** Directory holding index.html, ui.js, and ui.css. */
  uiRoot?: string;
  /** Exit after this long with no connected client and no request. 0 never exits. */
  idleMs?: number;
  /** Called after the host has shut down, by request or by idling out. */
  onExit?: () => void;
}

export interface Host {
  url: string;
  port: number;
  token: string;
  workspace: Workspace;
  close(reason: string): Promise<void>;
  releaseSync(): void;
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
  const issues = (error as { issues?: unknown }).issues;
  if (Array.isArray(issues)) return json(400, { code: "bad-request", message: describe(issues) });
  return json(500, {
    code: "internal",
    message: error instanceof Error ? error.message : String(error),
  });
}

const STARTED = new Date().toISOString();

/** One readable sentence for a refused command or query, never a schema dump. */
function describe(issues: unknown[]): string {
  const first = issues[0] as { path?: unknown[]; message?: string; code?: string } | undefined;
  if (!first) return "The request was not understood";
  const at = first.path?.length ? `${first.path.join(".")}: ` : "";
  const hint =
    first.code === "invalid_union_discriminator"
      ? ` The running Webilot host (pid ${process.pid}, started ${STARTED}) is older than this window; reload the window to replace it, or end process ${process.pid}.`
      : "";
  return `The request was refused — ${at}${first.message ?? "invalid"}.${hint}`;
}

function send(req: IncomingMessage, res: ServerResponse, reply: Reply): void {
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

/**
 * The one process that owns every repository's engine and session lock. Browser tabs and VS Code
 * windows are all clients of it, so any number of them can attach to one session.
 */
export async function createHost(options: HostOptions = {}): Promise<Host> {
  const bind = options.host ?? "127.0.0.1";
  if (bind !== "127.0.0.1" && bind !== "::1")
    throw new Error("Refusing to bind anything but loopback: host accepts 127.0.0.1 or ::1");
  const token = options.token ?? randomBytes(32).toString("base64url");
  const uiRoot = options.uiRoot ?? fileURLToPath(new URL("../../ui/dist/", import.meta.url));
  const workspace = new Workspace(options);
  const streams = new Map<string, Stream>();
  const opened = new Set<ChatService>();
  let port = options.port ?? 0;

  const streamFor = (chat: ChatService): Stream => {
    let stream = streams.get(chat.id);
    if (!stream) {
      const created = new Stream();
      streams.set(chat.id, created);
      chat.subscribe((state) => created.state(state));
      // Work a command started but did not wait for reports here, to every attached client.
      chat.onNotice((notice) => created.notice(notice));
      stream = created;
    }
    return stream;
  };
  const chatFor = async (id: string): Promise<ChatService> => {
    const chat = await workspace.get(id);
    if (!chat) throw new ApiError(404, "not-found", `No repository ${id} is open on this host`);
    return chat;
  };
  const opening = async (path: unknown): Promise<ChatService> => {
    if (typeof path !== "string" || !path)
      throw new ApiError(400, "bad-request", "Name a path inside a repository");
    try {
      const { chat } = await workspace.open(path);
      opened.add(chat);
      streamFor(chat);
      const notice = chat.takeNotice();
      if (notice) streamFor(chat).notice(notice);
      return chat;
    } catch (cause) {
      throw new ApiError(400, "bad-request", (cause as Error).message);
    }
  };

  let last = Date.now();
  const busy = (): boolean => [...streams.values()].some((stream) => stream.size > 0);
  const idle =
    options.idleMs && options.idleMs > 0
      ? setInterval(
          () => {
            if (busy()) last = Date.now();
            else if (Date.now() - last > options.idleMs!)
              void close("idle with no clients").then(() => options.onExit?.());
          },
          Math.min(options.idleMs, 30000),
        )
      : undefined;
  idle?.unref();

  const body = (ctx: { body: unknown }): Record<string, unknown> =>
    ctx.body && typeof ctx.body === "object" ? (ctx.body as Record<string, unknown>) : {};

  const routes: Route[] = [
    {
      method: "GET",
      pattern: "/api/health",
      handler: () => json(200, { protocol: HOST_PROTOCOL, pid: process.pid, startedAt: STARTED }),
    },
    { method: "GET", pattern: "/api/repos", handler: () => json(200, workspace.list()) },
    {
      method: "POST",
      pattern: "/api/repos/open",
      handler: async (ctx) => {
        const chat = await opening(body(ctx).path);
        return json(
          200,
          workspace.list().find((entry) => entry.id === chat.id),
        );
      },
    },
    {
      method: "GET",
      pattern: "/api/r/:id/state",
      handler: async (ctx) => json(200, await (await chatFor(ctx.params.id!)).state()),
    },
    {
      method: "GET",
      pattern: "/api/r/:id/events",
      handler: async (ctx) => {
        const chat = await chatFor(ctx.params.id!);
        streamFor(chat).add(ctx.res, await chat.state(), () => (last = Date.now()));
        return null;
      },
    },
    {
      method: "POST",
      pattern: "/api/r/:id/command",
      handler: async (ctx) => {
        const chat = await chatFor(ctx.params.id!);
        const result = await chat.command(parseCommand(body(ctx).command));
        // Every attached client hears what happened, not only the one that asked.
        if (result.notice) streamFor(chat).notice(result.notice);
        return json(200, result);
      },
    },
    {
      method: "POST",
      pattern: "/api/r/:id/query",
      handler: async (ctx) => {
        const chat = await chatFor(ctx.params.id!);
        try {
          return json(200, await chat.query(parseQuery(body(ctx).query)));
        } catch (cause) {
          if (cause instanceof ApiError || Array.isArray((cause as { issues?: unknown }).issues))
            throw cause;
          throw new ApiError(400, "bad-request", (cause as Error).message);
        }
      },
    },
    {
      method: "POST",
      pattern: "/api/shutdown",
      handler: () => {
        setImmediate(() => void close("shutdown requested").then(() => options.onExit?.()));
        return json(200, { ok: true });
      },
    },
  ];

  const http = createHttpServer((req, res) => {
    void handle(req, res);
  });
  http.on("clientError", (_error, socket) => socket.destroy());

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    last = Date.now();
    const method = req.method === "HEAD" ? "GET" : (req.method ?? "GET");
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${bind === "::1" ? "[::1]" : bind}:${port}`);
    } catch {
      return send(
        req,
        res,
        json(400, { code: "bad-request", message: "Malformed request target" }),
      );
    }
    try {
      const denied = guard(req, url, { port, token });
      if (denied) return send(req, res, denied);
      if (method === "GET" && !url.pathname.startsWith("/api/")) {
        const asset = await serveStatic(uiRoot, url.pathname);
        return send(
          req,
          res,
          asset ?? json(404, { code: "not-found", message: `No such resource: ${url.pathname}` }),
        );
      }
      const found = match(routes, method, url.pathname);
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
    if (idle) clearInterval(idle);
    closing = (async () => {
      const done = new Promise<void>((settle) => http.close(() => settle()));
      await Promise.all([...streams.values()].map((stream) => stream.end(reason)));
      // Ending the SSE responses is not enough: their sockets keep the loop alive, close() never
      // resolves, and a hard kill strands every writer.lock this host holds.
      http.closeAllConnections();
      await done;
      await workspace.close();
    })();
    return closing;
  }

  await new Promise<void>((settle, reject) => {
    http.once("error", reject);
    http.listen({ host: bind, port, exclusive: true }, () => settle());
  });
  const address = http.address();
  port = typeof address === "object" && address ? address.port : port;
  const authority = bind === "::1" ? `[::1]:${port}` : `${bind}:${port}`;
  return {
    url: `http://${authority}/`,
    port,
    token,
    workspace,
    close,
    releaseSync: () => workspace.releaseSync([...opened]),
  };
}

/** The address a browser opens for one repository. The token rides in the fragment, never the query. */
export function consoleUrl(base: string, token: string, repoId?: string): string {
  return `${base}#t=${encodeURIComponent(token)}${repoId ? `&r=${repoId}` : ""}`;
}
