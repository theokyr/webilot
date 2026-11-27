import type { ServerResponse } from "node:http";
import type { SessionEvent, Snapshot, StreamEventName } from "./contract.js";
import { SECURITY_HEADERS } from "./guard.js";

const RING = 256;
const HEARTBEAT_MS = 15000;

interface Client {
  res: ServerResponse;
  /** At most one snapshot is ever in flight; a superseded one is simply dropped. */
  pending?: Snapshot;
  queue: SessionEvent[];
  /** The reason to send, or undefined when this client is in step. */
  desynced?: string;
  writable: boolean;
}

// JSON.stringify never emits a raw newline, so one data: line per frame is always well formed.
const frame = (name: StreamEventName, data: unknown, id?: number): string =>
  `${id === undefined ? "" : `id: ${id}\n`}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

export class Stream {
  private readonly clients = new Set<Client>();
  private readonly heartbeat: NodeJS.Timeout;
  constructor() {
    this.heartbeat = setInterval(() => {
      for (const client of this.clients) if (client.writable) client.res.write(":ping\n\n");
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }
  /**
   * `behind` is set when the client reconnected with a Last-Event-ID older than the current
   * revision. Per-event replay from a revision is not possible — a revision counts mutations,
   * not events — so the honest answer is desync and let the client refetch.
   */
  add(res: ServerResponse, snapshot: Snapshot, behind: boolean): void {
    res.socket?.setNoDelay(true);
    res.setTimeout(0);
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      ...SECURITY_HEADERS,
    });
    const client: Client = {
      res,
      queue: [],
      writable: true,
      pending: snapshot,
      ...(behind ? { desynced: "this client reconnected behind the current revision" } : {}),
    };
    this.clients.add(client);
    res.on("close", () => this.clients.delete(client));
    this.flush(client);
  }
  broadcast(snapshot: Snapshot): void {
    for (const client of this.clients) {
      client.pending = snapshot;
      this.flush(client);
    }
  }
  publish(event: SessionEvent): void {
    for (const client of this.clients) {
      client.queue.push(event);
      // Events are never dropped silently. Past the ring the backlog is discarded whole and
      // the client is told to refetch the verified log instead of receiving a gap.
      if (client.queue.length > RING) {
        client.queue.length = 0;
        client.desynced = `more than ${RING} events were queued for this client`;
      }
      this.flush(client);
    }
  }
  desync(reason: string): void {
    for (const client of this.clients) {
      client.queue.length = 0;
      client.desynced = reason;
      this.flush(client);
    }
  }
  private flush(client: Client): void {
    if (!client.writable) return;
    const reason = client.desynced;
    if (reason !== undefined) {
      delete client.desynced;
      if (!this.write(client, frame("desync", { reason }))) return;
    }
    while (client.queue.length) {
      const event = client.queue.shift()!;
      if (!this.write(client, frame("event", event))) return;
    }
    const snapshot = client.pending;
    if (!snapshot) return;
    delete client.pending;
    this.write(client, frame("snapshot", snapshot, snapshot.rev));
  }
  private write(client: Client, chunk: string): boolean {
    if (client.res.write(chunk)) return true;
    client.writable = false;
    client.res.once("drain", () => {
      client.writable = true;
      this.flush(client);
    });
    return false;
  }
  async end(reason: string): Promise<void> {
    clearInterval(this.heartbeat);
    const clients = [...this.clients];
    this.clients.clear();
    await Promise.all(
      clients.map(
        (client) =>
          new Promise<void>((done) => {
            client.res.write(frame("bye", { reason }));
            client.res.end(() => done());
          }),
      ),
    );
  }
}
