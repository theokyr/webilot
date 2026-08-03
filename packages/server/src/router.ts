import type { IncomingMessage, ServerResponse } from "node:http";
import type { ErrorBody, ErrorCode, RejectionEnvelope } from "./contract.js";

export interface Reply {
  status: number;
  body: string | Buffer;
  type: string;
  headers?: Record<string, string>;
}
export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
  /** Parsed JSON for POST routes, undefined for GET. */
  body: unknown;
}
/** Returning null means the handler wrote the response itself, as the SSE route does. */
export type Handler = (ctx: Ctx) => Reply | null | Promise<Reply | null>;
export interface Route {
  method: "GET" | "POST";
  pattern: string;
  handler: Handler;
}

export class ApiError extends Error {
  /** The refusal diagnostic, when the boundary that refused produced one. */
  rejection?: RejectionEnvelope;
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly rev?: number,
  ) {
    super(message);
  }
  withRejection(rejection: RejectionEnvelope): ApiError {
    this.rejection = rejection;
    return this;
  }
}
export const errorBody = (error: ApiError): ErrorBody => ({
  code: error.code,
  message: error.message,
  ...(error.rev === undefined ? {} : { rev: error.rev }),
  ...(error.rejection ? { rejection: error.rejection } : {}),
});

export const json = (status: number, value: unknown): Reply => ({
  status,
  body: `${JSON.stringify(value)}\n`,
  type: "application/json; charset=utf-8",
});
export const text = (status: number, value: string, type: string): Reply => ({
  status,
  body: value,
  type,
});

export interface Match {
  route: Route;
  params: Record<string, string>;
}

/**
 * One `:param` segment form and nothing else — no wildcards, no optional segments, no regex.
 * Literal routes must be listed before the parameterized ones that could also match them.
 * Returns 404 when no pattern matched at all and 405 when only the method differed.
 */
export function match(routes: Route[], method: string, pathname: string): Match | 404 | 405 {
  const parts = pathname.split("/");
  let allowed = false;
  for (const route of routes) {
    const pattern = route.pattern.split("/");
    if (pattern.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (const [index, segment] of pattern.entries()) {
      const value = parts[index]!;
      if (segment.startsWith(":")) {
        if (!value) ok = false;
        else
          try {
            params[segment.slice(1)] = decodeURIComponent(value);
          } catch {
            throw new ApiError(
              400,
              "bad-request",
              "Request path carries malformed percent-encoding",
            );
          }
      } else if (segment !== value) ok = false;
      if (!ok) break;
    }
    if (!ok) continue;
    if (route.method !== method) {
      allowed = true;
      continue;
    }
    return { route, params };
  }
  return allowed ? 405 : 404;
}
