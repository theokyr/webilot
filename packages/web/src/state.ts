import type { ErrorCode, Health, SessionEvent, Snapshot } from "@webilot/server";

export type Panel = "prompt" | "patch" | "asks" | "turns" | "events" | "handoff";
export type Connection = "connecting" | "live" | "retrying" | "offline";

/** The structural shape of `ApiFailure`; kept here so nothing in state imports the transport. */
export interface Failure {
  code: ErrorCode;
  message: string;
  status: number;
  rev?: number;
}

export interface UiState {
  panel: Panel;
  /** Whether the detail drawer is showing. Everything in it is optional to the chat itself. */
  drawerOpen: boolean;
  /** The open turn the rail and timeline are focused on. */
  selectedTurn: string | null;
  /** Survives a repaint of the composer, so a rejected candidate is never lost. */
  pasteBuffer: string;
  /** The message being written. Survives a repaint and a trip through the drawer. */
  draft: string;
  /** Diff sections the operator opened, by `<turnId>:<path>`. */
  expandedFiles: Set<string>;
  error: Failure | null;
  notice: string | null;
  connection: Connection;
  /** Epoch milliseconds of the last stream frame; how the shell reports staleness honestly. */
  contactedAt: number;
  /** Local in-flight request count. `snapshot().busy` is the server's own answer. */
  busy: number;
}

export const ui: UiState = {
  panel: "prompt",
  drawerOpen: false,
  selectedTurn: null,
  pasteBuffer: "",
  draft: "",
  expandedFiles: new Set(),
  error: null,
  notice: null,
  connection: "connecting",
  contactedAt: 0,
  busy: 0,
};

const EVENT_RING = 500;
const listeners = new Set<() => void>();
let latest: Snapshot | null = null;
let current = -1;
let facts: Health | null = null;
let log: SessionEvent[] = [];
let queued = false;
let noticeTimer = 0;

export const snapshot = (): Snapshot | null => latest;
export const rev = (): number => (current < 0 ? 0 : current);
export const health = (): Health | null => facts;
/** Live; treat as read-only. */
export const events = (): readonly SessionEvent[] => log;

export function subscribe(listener: () => void): void {
  listeners.add(listener);
}

/** Coalesced to one frame: a snapshot plus a burst of events repaints the page once. */
export function notify(): void {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    for (const listener of listeners) listener();
  });
}

/**
 * Monotonic by revision, so a snapshot that lost a race can never rewind the view. Returns false
 * when the frame was dropped.
 */
export function applySnapshot(next: Snapshot): boolean {
  if (next.rev <= current) return false;
  current = next.rev;
  latest = next;
  notify();
  return true;
}

/** A new stream connection may be a new server process, whose revisions start again at zero. */
export function resetRev(): void {
  current = -1;
}

export function setHealth(next: Health): void {
  facts = next;
  notify();
}

export function setEvents(next: SessionEvent[]): void {
  log = next.slice(-EVENT_RING);
  notify();
}

export function pushEvent(event: SessionEvent): void {
  log.push(event);
  if (log.length > EVENT_RING) log.splice(0, log.length - EVENT_RING);
  notify();
}

export function markContact(): void {
  ui.contactedAt = Date.now();
}

export function setConnection(next: Connection): void {
  if (ui.connection === next) return;
  ui.connection = next;
  notify();
}

/** Selecting a panel opens the drawer: choosing a detail and asking to see it are one gesture. */
export function setPanel(panel: Panel): void {
  ui.panel = panel;
  ui.drawerOpen = true;
  notify();
}

export function setDrawer(open: boolean): void {
  if (ui.drawerOpen === open) return;
  ui.drawerOpen = open;
  notify();
}

export function setUi(patch: Partial<UiState>): void {
  Object.assign(ui, patch);
  notify();
}

/** Duck-typed rather than instanceof, so this module never depends on the transport. */
export function setError(cause: unknown): void {
  const source = cause as Partial<Failure>;
  ui.error = {
    code: typeof source.code === "string" ? source.code : "internal",
    message: typeof source.message === "string" && source.message ? source.message : String(cause),
    status: typeof source.status === "number" ? source.status : 0,
    ...(typeof source.rev === "number" ? { rev: source.rev } : {}),
  };
  notify();
}

export function clearError(): void {
  if (!ui.error) return;
  ui.error = null;
  notify();
}

export function setNotice(message: string | null): void {
  ui.notice = message;
  clearTimeout(noticeTimer);
  if (message !== null) noticeTimer = setTimeout(() => setNotice(null), 6000);
  notify();
}

export function beginWork(): void {
  ui.busy++;
  notify();
}

export function endWork(): void {
  ui.busy = Math.max(0, ui.busy - 1);
  notify();
}
