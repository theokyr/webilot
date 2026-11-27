/**
 * The extension's connection to the Webilot host: start or attach it, send it requests, and keep
 * one event stream per repository open. The host owns every engine and lock; this side owns
 * nothing that could go stale except a port and a token, which it re-reads when the host restarts.
 */
import { request, type IncomingMessage } from "node:http";
import { call, ensureHost, HOST_PROTOCOL, type HostRecord } from "@webilot/host/discovery";
import type {
  ChatState,
  ClientCommand,
  ClientQuery,
  CommandResult,
  Notice,
  QueryResults,
} from "@webilot/app/contract";

export interface RepositoryRef {
  id: string;
  root: string;
  name: string;
  superproject?: string;
}

export class HostLink {
  private record?: HostRecord;
  private starting?: Promise<HostRecord>;
  private stream?: { repo: string; req: ReturnType<typeof request>; closed: boolean };

  constructor(
    /** argv that starts the bundled host, e.g. [electron, "host.cjs", "--ui", dir]. */
    private readonly start: string[],
    private readonly env: NodeJS.ProcessEnv,
  ) {}

  private async host(): Promise<HostRecord> {
    if (this.record) return this.record;
    this.starting ??= ensureHost({
      protocol: HOST_PROTOCOL,
      command: this.start,
      env: this.env,
      onReplaced: (old) => this.replaced?.(old),
    })
      .then((record) => (this.record = record))
      .finally(() => delete this.starting);
    return this.starting;
  }

  /** One request; a dead host is restarted once and the request retried. */
  private async send(method: "GET" | "POST", path: string, payload?: unknown): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const record = await this.host();
      try {
        const reply = await call(record, method, path, payload);
        const value = JSON.parse(reply.body) as unknown;
        if (reply.status !== 200)
          throw Object.assign(new Error((value as { message?: string }).message ?? reply.body), {
            status: reply.status,
          });
        return value;
      } catch (cause) {
        const refused = (cause as NodeJS.ErrnoException).code === "ECONNREFUSED";
        if (!refused || attempt > 0) throw cause;
        delete this.record;
      }
    }
  }

  open(path: string): Promise<RepositoryRef> {
    return this.send("POST", "/api/repos/open", { path }) as Promise<RepositoryRef>;
  }
  repos(): Promise<RepositoryRef[]> {
    return this.send("GET", "/api/repos") as Promise<RepositoryRef[]>;
  }
  command(repo: string, command: ClientCommand): Promise<CommandResult> {
    return this.send("POST", `/api/r/${repo}/command`, { command }) as Promise<CommandResult>;
  }
  query<K extends ClientQuery["type"]>(
    repo: string,
    query: Extract<ClientQuery, { type: K }>,
  ): Promise<QueryResults[K]> {
    return this.send("POST", `/api/r/${repo}/query`, { query }) as Promise<QueryResults[K]>;
  }
  async url(repo: string): Promise<string> {
    const record = await this.host();
    return `http://127.0.0.1:${record.port}/#t=${encodeURIComponent(record.token)}&r=${repo}`;
  }

  /**
   * Follows one repository's events. A dropped stream reconnects with backoff, restarting the
   * host when it is gone; following another repository closes the previous stream.
   */
  follow(
    repo: string,
    onState: (state: ChatState) => void,
    onNotice: (notice: Notice) => void,
  ): void {
    this.unfollow();
    const held = { repo, closed: false } as NonNullable<HostLink["stream"]>;
    let delay = 250;
    const connect = async (): Promise<void> => {
      if (held.closed) return;
      let record: HostRecord;
      try {
        record = await this.host();
      } catch {
        setTimeout(() => void connect(), (delay = Math.min(delay * 2, 10000)));
        return;
      }
      const retry = (): void => {
        if (held.closed) return;
        delete this.record;
        setTimeout(() => void connect(), (delay = Math.min(delay * 2, 10000)));
      };
      const req = request(
        {
          host: "127.0.0.1",
          port: record.port,
          path: `/api/r/${repo}/events?t=${encodeURIComponent(record.token)}`,
          headers: { accept: "text/event-stream" },
        },
        (res: IncomingMessage) => {
          if (res.statusCode !== 200) {
            res.resume();
            // An unknown repository means the host restarted and forgot it: reopen, then retry.
            if (res.statusCode === 404) this.reopen?.(repo);
            retry();
            return;
          }
          delay = 250;
          let buffer = "";
          let transcript: ChatState["transcript"] = [];
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            buffer += chunk;
            let end: number;
            while ((end = buffer.indexOf("\n\n")) !== -1) {
              const block = buffer.slice(0, end);
              buffer = buffer.slice(end + 2);
              let event = "message";
              let data = "";
              for (const line of block.split("\n")) {
                if (line.startsWith("event: ")) event = line.slice(7);
                else if (line.startsWith("data: ")) data += line.slice(6);
              }
              if (!data) continue;
              if (event === "state") {
                const next = JSON.parse(data) as ChatState;
                // An omitted transcript means "unchanged since the last frame on this stream".
                if (next.transcript) transcript = next.transcript;
                else next.transcript = transcript;
                onState(next);
              } else if (event === "notice") onNotice(JSON.parse(data) as Notice);
            }
          });
          res.on("end", retry);
          res.on("error", retry);
        },
      );
      req.on("error", retry);
      req.end();
      held.req = req;
    };
    this.stream = held;
    void connect();
  }

  /** Set by the owner: told when an older host was stopped to make way for this one. */
  replaced?: (old: HostRecord) => void;

  /** Set by the owner: how to re-open a repository the host no longer knows. */
  reopen?: (repo: string) => void;

  unfollow(): void {
    if (!this.stream) return;
    this.stream.closed = true;
    this.stream.req?.destroy();
    delete this.stream;
  }
}
