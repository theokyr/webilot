import { requestSchema } from "@webilot/domain";

const PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/, "private key"],
  [/(?:api[_-]?key|token|secret|password)\s*[=:]\s*[^\s,]{8,}/i, "credential-like value"],
  [/\b(?:ghp|github_pat|sk)-[A-Za-z0-9_-]{16,}\b/, "token-like value"],
];

/** Indicative only: an empty result is not evidence that the text carries no secret. */
export function secretWarnings(text: string): string[] {
  return PATTERNS.filter(([pattern]) => pattern.test(text)).map(([, name]) => name);
}

export interface DisclosureOptions {
  omitted?: string[];
}
export interface Disclosure {
  bytes: number;
  includedPaths: string[];
  omitted: string[];
  secretWarnings: string[];
  redisclosure: boolean;
}

export function disclosure(json: string, options: DisclosureOptions = {}): Disclosure {
  // Derived from the bytes that will actually leave the machine rather than from a caller's
  // summary of them, so the gate cannot describe something other than what is copied.
  const request = requestSchema.parse(JSON.parse(json));
  return {
    bytes: Buffer.byteLength(json),
    includedPaths: request.context.filter((x) => x.kind === "source").map((x) => x.label),
    omitted: options.omitted ?? [],
    secretWarnings: secretWarnings(json),
    // A handoff carries prior material to a conversation that never saw it, so the gate must
    // say re-disclosure. This reads a label to decide a warning, never an authorization.
    redisclosure: request.context.some(
      (x) => x.kind === "evidence" && x.label.startsWith("handoff:"),
    ),
  };
}
