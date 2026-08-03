import type { ErrorBody, ErrorCode, RejectionEnvelope, Snapshot } from "@webilot/server";
import { applySnapshot, beginWork, clearError, endWork, rev, setError } from "./state.js";

/** The one error type the views render. `message` is the server's sentence, never reworded here. */
export class ApiFailure extends Error {
  readonly rev?: number;
  /** Present on a refused candidate: the harness's own coded diagnostic, never re-derived here. */
  readonly rejection?: RejectionEnvelope;
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    rev?: number,
    rejection?: RejectionEnvelope,
  ) {
    super(message);
    this.name = "ApiFailure";
    if (rev !== undefined) this.rev = rev;
    if (rejection !== undefined) this.rejection = rejection;
  }
}

const CODES: Record<number, ErrorCode> = {
  400: "bad-request",
  401: "unauthorized",
  403: "forbidden",
  404: "not-found",
  405: "method-not-allowed",
  409: "stale",
  413: "payload-too-large",
  415: "unsupported-media-type",
  422: "rejected",
};

// Memory only. main.ts mirrors it into sessionStorage, which is per-tab and dies with the tab.
let token = "";

export function setToken(value: string): void {
  token = value;
}

export function hasToken(): boolean {
  return token !== "";
}

/** EventSource cannot set a header, so the stream — and only the stream — carries `?t=`. */
export function streamUrl(): string {
  return `/api/events?t=${encodeURIComponent(token)}&rev=${rev()}`;
}

async function failure(response: Response): Promise<ApiFailure> {
  let body: Partial<ErrorBody> = {};
  try {
    body = (await response.json()) as Partial<ErrorBody>;
  } catch {
    /* not every refusal is JSON; the status still says something true */
  }
  return new ApiFailure(
    response.status,
    typeof body.code === "string" ? body.code : (CODES[response.status] ?? "internal"),
    typeof body.message === "string" && body.message
      ? body.message
      : `${response.status} ${response.statusText}`,
    typeof body.rev === "number" ? body.rev : undefined,
    body.rejection,
  );
}

async function call<T>(
  path: string,
  init: RequestInit,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  beginWork();
  try {
    const response = await fetch(path, {
      ...init,
      cache: "no-store",
      credentials: "omit",
      headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` },
    });
    if (!response.ok) throw await failure(response);
    return await read(response);
  } catch (cause) {
    if (cause instanceof ApiFailure) throw cause;
    throw new ApiFailure(0, "internal", `The local server did not answer: ${String(cause)}`);
  } finally {
    endWork();
  }
}

export function getJson<T>(path: string): Promise<T> {
  return call(path, { method: "GET" }, (response) => response.json() as Promise<T>);
}

export function getText(path: string): Promise<string> {
  return call(path, { method: "GET" }, (response) => response.text());
}

/**
 * Every mutation carries the revision the operator is looking at and returns `{rev, snapshot}`,
 * which is applied here so a caller never has to. `rev` is written last so no body can override it.
 */
export async function post<T>(path: string, body: Record<string, unknown> = {}): Promise<T> {
  try {
    const result = await call<T>(
      path,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, rev: rev() }),
      },
      (response) => response.json() as Promise<T>,
    );
    const carried = (result as { snapshot?: Snapshot }).snapshot;
    if (carried) applySnapshot(carried);
    return result;
  } catch (cause) {
    // A stale revision means the server touched nothing, so re-read what it actually has. It is
    // deliberately not retried: resubmitting against state the operator has not seen is the one
    // thing the revision guard exists to prevent.
    if (cause instanceof ApiFailure && cause.code === "stale")
      await refresh().catch(() => undefined);
    throw cause;
  }
}

export async function refresh(): Promise<Snapshot> {
  const next = await getJson<Snapshot>("/api/snapshot");
  applySnapshot(next);
  return next;
}

/** The standard view idiom: run, and on refusal put the server's sentence in the error banner. */
export async function attempt<T>(work: () => Promise<T>): Promise<T | undefined> {
  clearError();
  try {
    return await work();
  } catch (cause) {
    setError(cause);
    return undefined;
  }
}
