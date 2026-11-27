import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { json, type Reply } from "./router.js";

export const MAX_BODY = 4 * 1024 * 1024;

/**
 * Sent with every served HTML document.
 *
 * `script-src 'self'` is load-bearing well beyond ordinary hygiene. The page holds the bearer
 * token in memory, and this server's authority is `git apply` into the live worktree. Relaxing
 * script-src in any direction — a CDN origin, an inline hash, 'unsafe-inline' — converts that
 * token into an exfiltration target and hands an injected script the operator's repository.
 * Every model-authored string reaching the page is untrusted input, so assume the injection.
 */
export const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "object-src 'none'",
].join("; ");

export const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  // Nothing this server serves may be written to the browser's disk cache. Snapshots, session
  // listings, and turn artifacts carry repository source and the operator's own prose, and they
  // would otherwise outlive the process that minted the token guarding them. It also means a
  // reload always sees the console this process is actually serving rather than an earlier one.
  "cache-control": "no-store",
};

export interface GuardOptions {
  port: number;
  token: string;
}

function authorities(port: number): Set<string> {
  const names = ["127.0.0.1", "localhost", "[::1]"];
  const set = new Set(names.map((name) => `${name}:${port}`));
  // A browser omits the authority port only for the default one. Nothing else may.
  if (port === 80) for (const name of names) set.add(name);
  return set;
}

function bearer(header: string | undefined): string | undefined {
  const [scheme, value] = (header ?? "").split(" ");
  return scheme?.toLowerCase() === "bearer" && value ? value : undefined;
}

function same(supplied: string, expected: string): boolean {
  const left = Buffer.from(supplied);
  const right = Buffer.from(expected);
  // Length first: timingSafeEqual throws on a mismatch, and the length is public anyway.
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Returns the rejection to send, or undefined when the request may proceed. */
export function guard(req: IncomingMessage, url: URL, options: GuardOptions): Reply | undefined {
  const method = req.method ?? "GET";
  const allowed = authorities(options.port);
  const host = req.headers.host?.toLowerCase();
  // The anti-DNS-rebinding control. A remote page that resolves its own name to 127.0.0.1
  // passes an Origin check — the origin genuinely is its own — but it cannot forge Host, which
  // the browser fills in from the name it dialled. Without this the loopback bind means nothing.
  if (!host || !allowed.has(host))
    return json(403, {
      code: "forbidden",
      message: `Host header is not a loopback authority for port ${options.port}`,
    });
  const origin = req.headers.origin?.toLowerCase();
  if (origin === undefined || origin === "null") {
    if (method !== "GET" && method !== "HEAD")
      return json(403, {
        code: "forbidden",
        message: "A mutating request must carry a same-origin Origin header",
      });
  } else if (!allowed.has(origin.replace(/^http:\/\//, "")) || !origin.startsWith("http://"))
    return json(403, {
      code: "forbidden",
      message: "Origin is not the loopback origin of this server",
    });
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site !== "same-origin" && site !== "none")
    return json(403, {
      code: "forbidden",
      message: `Sec-Fetch-Site is ${site}; this server answers same-origin requests only`,
    });
  // The document, its stylesheet, and its modules are inert and unauthenticated: a <script src>
  // cannot send an Authorization header, so requiring one there would only break the page.
  if (!url.pathname.startsWith("/api/")) return undefined;
  // EventSource cannot set a header either, so the stream — and only the stream — accepts the
  // token in the query. Everywhere else it stays out of Referer, proxy logs, and history.
  const supplied =
    /^\/api\/r\/[^/]+\/events$/.test(url.pathname) && method === "GET"
      ? (url.searchParams.get("t") ?? bearer(req.headers.authorization))
      : bearer(req.headers.authorization);
  if (!supplied || !same(supplied, options.token))
    return json(401, { code: "unauthorized", message: "A valid bearer token is required" });
  if (method === "POST") {
    // Required so that no simple cross-origin POST exists: a JSON content-type forces a
    // preflight, and this server implements no CORS at all, so the preflight has nothing to
    // succeed against. That is also why every mutation is a POST and there is no DELETE route.
    const type = (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (type !== "application/json")
      return json(415, {
        code: "unsupported-media-type",
        message: "Mutating requests require content-type: application/json",
      });
  }
  return undefined;
}
