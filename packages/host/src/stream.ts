import type { ServerResponse } from "node:http";
import type { ChatState, Notice } from "@webilot/app/contract";
import { SECURITY_HEADERS } from "./guard.js";

const HEARTBEAT_MS = 15000;

interface Client {
  res: ServerResponse;
  /** At most one state is ever queued; a superseded one is simply dropped. */
  pending?: ChatState;
  notices: Notice[];
  writable: boolean;
  /** The transcript revision this client already holds. */
  rev?: string;
}

// JSON.stringify never emits a raw newline, so one data: line per frame is always well formed.
const frame = (name: string, data: unknown): string =>
  `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

/** Server-sent events for one repository's chat: the latest state, and notices in order. */
export class Stream {
  private readonly clients = new Set<Client>();
  private readonly heartbeat: NodeJS.Timeout;
  constructor() {
    this.heartbeat = setInterval(() => {
      for (const client of this.clients) if (client.writable) client.res.write(":ping\n\n");
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }
  get size(): number {
    return this.clients.size;
  }
  add(res: ServerResponse, state: ChatState, onClose: () => void): void {
    res.socket?.setNoDelay(true);
    res.setTimeout(0);
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      ...SECURITY_HEADERS,
    });
    const client: Client = { res, notices: [], writable: true, pending: state };
    this.clients.add(client);
    res.on("close", () => {
      this.clients.delete(client);
      onClose();
    });
    this.flush(client);
  }
  state(state: ChatState): void {
    for (const client of this.clients) {
      client.pending = state;
      this.flush(client);
    }
  }
  notice(notice: Notice): void {
    for (const client of this.clients) {
      client.notices.push(notice);
      this.flush(client);
    }
  }
  private flush(client: Client): void {
    if (!client.writable) return;
    while (client.notices.length)
      if (!this.write(client, frame("notice", client.notices.shift()))) return;
    const state = client.pending;
    if (!state) return;
    delete client.pending;
    // The transcript is most of a state's bytes and rarely what changed: a client that already
    // holds this revision is sent the state without it.
    const same = client.rev === state.transcriptRev;
    client.rev = state.transcriptRev;
    const { transcript, ...rest } = state;
    this.write(client, frame("state", same ? rest : { ...rest, transcript }));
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
