import type { ByePayload, DesyncPayload, SessionEvent, Snapshot } from "@webilot/server";
import { getJson, refresh, streamUrl } from "./api.js";
import {
  applySnapshot,
  markContact,
  notify,
  pushEvent,
  resetRev,
  setConnection,
  setError,
  setEvents,
  setNotice,
  ui,
} from "./state.js";

const MAX_BACKOFF = 15000;
/**
 * `limit` selects the TAIL of the verified chain — the newest N in chain order, oldest first —
 * so this is the recent history, not the first N events the session ever recorded. It matches the
 * ring `state.setEvents` keeps, because asking for less would throw away history the view has room
 * for and asking for more would be discarded on arrival.
 */
const EVENT_TAIL = 500;
let source: EventSource | null = null;
let attempts = 0;
let retryTimer = 0;
let ticker = 0;
let stopped = false;
let detail = "";
let retryAt = 0;

/** Why the stream is not live, in the server's or the browser's own terms. */
export const streamDetail = (): string => detail;
/** Milliseconds until the next reconnect, or 0 when none is scheduled. */
export const retryIn = (): number => (retryAt ? Math.max(0, retryAt - Date.now()) : 0);

function payload<T>(event: Event): T | undefined {
  try {
    return JSON.parse((event as MessageEvent<string>).data) as T;
  } catch {
    return undefined;
  }
}

/** Refetch everything the stream would have carried. Used at boot and on every desync. */
export async function reload(why?: string): Promise<void> {
  if (why) setNotice(`Resynchronising: ${why}`);
  try {
    const next = await refresh();
    setEvents(
      next.hasSession
        ? await getJson<SessionEvent[]>(`/api/session/events?limit=${EVENT_TAIL}`)
        : [],
    );
  } catch (cause) {
    setError(cause);
  }
}

function drop(): void {
  clearTimeout(retryTimer);
  retryAt = 0;
  source?.close();
  source = null;
}

function schedule(): void {
  attempts++;
  const delay = Math.min(MAX_BACKOFF, 500 * 2 ** Math.min(attempts, 5));
  retryAt = Date.now() + delay;
  clearTimeout(retryTimer);
  retryTimer = setTimeout(open, delay);
}

function open(): void {
  drop();
  setConnection("connecting");
  const stream = new EventSource(streamUrl());
  source = stream;
  stream.onopen = (): void => {
    attempts = 0;
    // A reconnect may have reached a different server process, whose revisions restart at zero.
    resetRev();
    detail = "";
    setConnection("live");
    markContact();
  };
  stream.onerror = (): void => {
    if (stopped) return;
    markContact();
    if (stream.readyState === EventSource.CLOSED) {
      detail = "the stream was closed by the browser or refused by the server";
      setConnection("offline");
      schedule();
    } else {
      detail = "the connection dropped and the browser is retrying";
      setConnection("retrying");
    }
    notify();
  };
  stream.addEventListener("snapshot", (event) => {
    markContact();
    const next = payload<Snapshot>(event);
    if (next) applySnapshot(next);
    else void reload("a snapshot frame could not be parsed");
  });
  stream.addEventListener("event", (event) => {
    markContact();
    const next = payload<SessionEvent>(event);
    if (next) pushEvent(next);
  });
  stream.addEventListener("desync", (event) => {
    markContact();
    void reload(payload<DesyncPayload>(event)?.reason ?? "the server reported a desynchronisation");
  });
  stream.addEventListener("bye", (event) => {
    // The server is going away deliberately. Retrying would only spin against a dead port.
    stopped = true;
    drop();
    detail = payload<ByePayload>(event)?.reason ?? "the server shut down";
    setConnection("offline");
    notify();
  });
}

export function connect(): void {
  stopped = false;
  attempts = 0;
  open();
  clearInterval(ticker);
  // Only while degraded, so the "last update" age on screen counts up instead of freezing on a
  // number the operator has no reason to distrust.
  ticker = setInterval(() => {
    if (ui.connection !== "live") notify();
  }, 1000);
}

/** Operator-initiated: clears the backoff and tries immediately. */
export function reconnect(): void {
  connect();
  void reload();
}

export function disconnect(): void {
  stopped = true;
  drop();
  clearInterval(ticker);
  detail = "disconnected in this tab";
  setConnection("offline");
}
