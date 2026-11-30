import type { z } from "zod";
import { estimateTokens } from "./context.js";
import {
  rejectionSchema,
  type ContextItem,
  type OpenTurn,
  type RejectionCode,
  type RejectionDetail,
  type RejectionEnvelope,
  type RejectionIssue,
  type RejectionStage,
  type StoredRejection,
} from "@webilot/domain";

/**
 * A refusal the harness can state in the protocol's own language.
 *
 * Every boundary on the receive path raises one of these instead of a bare Error, so the sentence
 * an operator reads, the code a model branches on, and the correction the harness is confident
 * enough to suggest are all one value derived at the point of refusal rather than reconstructed
 * later by matching prose.
 */
export class ProtocolRejection extends Error {
  constructor(
    readonly stage: RejectionStage,
    readonly issues: RejectionIssue[],
  ) {
    super(issues.map((issue) => issue.message).join("; "));
    this.name = "ProtocolRejection";
  }
}

export interface IssueOptions {
  detail?: RejectionDetail;
  suggestions?: string[];
}

export const issue = (
  code: RejectionCode,
  message: string,
  options: IssueOptions = {},
): RejectionIssue => ({
  code,
  message,
  ...(options.detail ? { detail: options.detail } : {}),
  suggestions: options.suggestions ?? [],
});

export const reject = (
  stage: RejectionStage,
  code: RejectionCode,
  message: string,
  options: IssueOptions = {},
): ProtocolRejection => new ProtocolRejection(stage, [issue(code, message, options)]);

/** Anything that escaped a boundary without classifying itself is reported as unclassified. */
export const asRejection = (error: unknown): ProtocolRejection =>
  error instanceof ProtocolRejection
    ? error
    : reject("harness", "harness.internal", (error as Error).message);

const FENCE = "```";
const excerpt = (text: string, at: number, radius = 40): string =>
  text.slice(Math.max(0, at - radius), at + radius);

/** Frame decoding failed. What the text looks like decides which of the two forms it nearly was. */
export function frameRejection(raw: string): ProtocolRejection {
  const trimmed = raw.trim();
  const fences = trimmed.split(FENCE).length - 1;
  if (trimmed.startsWith("{") && !trimmed.endsWith("}"))
    return reject(
      "frame",
      "frame.truncated",
      "Response must be exactly one raw JSON object or fenced json block with no surrounding content",
      {
        detail: { openedWith: "{", endedWith: trimmed.slice(-24) },
        suggestions: [
          "The candidate begins a JSON object but never closes it, so it was cut off rather than malformed.",
          "Return a smaller complete envelope: set status to partial, move the rest into continuation, and keep every action whole.",
        ],
      },
    );
  if (fences === 0)
    return reject(
      "frame",
      "frame.not_json_object",
      "Response must be exactly one raw JSON object or fenced json block with no surrounding content",
      {
        detail: { firstCharacter: trimmed.slice(0, 1) || "(empty)" },
        suggestions: [
          "Emit the envelope as raw JSON starting with { and ending with }, or wrap it in one code block opened by exactly ```json.",
          "Remove every sentence outside the envelope. Prose for the operator belongs in the message field.",
        ],
      },
    );
  const suggestions = [
    "Emit exactly one block whose opening line is ```json and whose closing line is ```, with nothing before or after it.",
  ];
  if (fences > 2)
    suggestions.push(
      `The text contains ${fences} backtick fences. Nested fences are not accepted; file text belongs inside a JSON string (find, replace, or content), not inside a second block. Raw JSON with no fence avoids the collision entirely.`,
    );
  else if (!/```json\r?\n/.test(trimmed))
    suggestions.push("The opening line must be exactly ```json — no other label and no spaces.");
  else suggestions.push("Remove the prose surrounding the block.");
  return reject(
    "frame",
    "frame.fence_not_exact",
    "Response must be exactly one raw JSON object or fenced json block with no surrounding content",
    { detail: { fences }, suggestions },
  );
}

/** JSON parsing failed. The position, the bytes around it, and known transport damage are named. */
export function parseRejection(
  error: Error,
  text: string,
  repairs: number,
  nearMisses: number[],
): ProtocolRejection {
  const at = Number(/position (\d+)/.exec(error.message)?.[1] ?? -1);
  const suggestions: string[] = [];
  if (at >= 0) suggestions.push(`Parsing stopped at offset ${at}: …${excerpt(text, at)}…`);
  if (nearMisses.length)
    suggestions.push(
      `Remove the transport backslashes before structural characters at offset(s) ${nearMisses.join(", ")}. JSON never escapes { } ( ) , or : outside a string.`,
    );
  if (repairs)
    suggestions.push(
      `${repairs} known transport escape(s) were already removed before parsing, so the remaining damage is not one Webilot repairs.`,
    );
  if (/Unexpected end of/i.test(error.message))
    suggestions.push(
      "The document ended early. Return status partial with a continuation instead of truncating the envelope.",
    );
  suggestions.push(
    "Real newlines inside find, replace, and content strings must be \\n escapes, and a backslash in file text must itself be escaped as \\\\.",
  );
  return reject(
    "json",
    "json.parse_failed",
    `JSON parse failed: ${error.message}; recognized repairs=${repairs}; near-misses=${nearMisses.join(",") || "none"}`,
    { detail: { ...(at >= 0 ? { position: at } : {}), repairs }, suggestions },
  );
}

const DIGEST_PREFIX = 8;
const digestAgrees = (claimed: unknown, turn: OpenTurn): boolean =>
  claimed === undefined ||
  (typeof claimed === "string" &&
    claimed.length >= DIGEST_PREFIX &&
    /^[a-f0-9]+$/.test(claimed) &&
    turn.requestDigest.startsWith(claimed));

/**
 * Which open turn a candidate answers. The turn id is what binds; `requestDigest` is optional
 * and, when present, must agree with the bound turn (an abbreviation of at least eight hex
 * characters is accepted). A candidate naming no turn binds only when exactly one is open.
 * Every value compared is untrusted, and every value returned is the harness's own.
 */
export function bindTurn(
  claim: Record<string, unknown>,
  sessionId: string,
  openTurns: OpenTurn[],
): { turn: OpenTurn; notice?: string } | undefined {
  if (claim.sessionId !== undefined && claim.sessionId !== sessionId) return undefined;
  if (typeof claim.turnId === "string") {
    const turn = openTurns.find((t) => t.turnId === claim.turnId);
    return turn && digestAgrees(claim.requestDigest, turn) ? { turn } : undefined;
  }
  if (claim.turnId !== undefined) return undefined;
  const candidates = openTurns.filter((t) => digestAgrees(claim.requestDigest, t));
  if (claim.requestDigest !== undefined && candidates.length === 1) return { turn: candidates[0]! };
  if (claim.requestDigest === undefined && openTurns.length === 1)
    return {
      turn: openTurns[0]!,
      notice: `The response named no turn; it was bound to ${openTurns[0]!.turnId}, the only open one.`,
    };
  return undefined;
}

/**
 * Binding failed. Each case quotes the values the harness holds, so the correction is exact.
 */
export function bindingRejection(
  claim: Record<string, unknown>,
  sessionId: string,
  openTurns: OpenTurn[],
): ProtocolRejection {
  const message = `Response identity does not match an open turn; ${
    openTurns.length
      ? `open turns are ${openTurns.map((t) => t.turnId).join(", ")}`
      : "no turns are open"
  }`;
  const open = openTurns.map((t) => t.turnId);
  if (!openTurns.length)
    return reject("binding", "binding.no_open_turns", message, {
      suggestions: [
        "Every turn of this session is resolved, discarded, or expired. Nothing can be answered until the operator builds a new request.",
      ],
    });
  if (claim.sessionId !== undefined && claim.sessionId !== sessionId)
    return reject("binding", "binding.session_mismatch", message, {
      detail: {
        expectedSessionId: sessionId,
        receivedSessionId: String(claim.sessionId),
        openTurns: open,
      },
      suggestions: [
        `This session is ${sessionId}. Answer the request that was actually pasted into this chat, copying its sessionId exactly, or omit sessionId.`,
      ],
    });
  const claimedTurn = typeof claim.turnId === "string" ? claim.turnId : undefined;
  const claimedDigest = typeof claim.requestDigest === "string" ? claim.requestDigest : undefined;
  if (claimedTurn === undefined && claimedDigest === undefined)
    return reject("binding", "binding.identity_missing", message, {
      detail: { openTurns: open },
      suggestions: [
        `Several turns are open (${open.join(", ")}). Name the one you are answering by copying its turnId from the request.`,
      ],
    });
  const sameTurn = claimedTurn && openTurns.find((t) => t.turnId === claimedTurn);
  if (sameTurn)
    return reject("binding", "binding.digest_mismatch", message, {
      detail: {
        turnId: sameTurn.turnId,
        expectedRequestDigest: sameTurn.requestDigest,
        receivedRequestDigest: claimedDigest ?? "",
      },
      suggestions: [
        `Turn ${sameTurn.turnId} is open but the requestDigest given does not belong to it. Copy it exactly (${sameTurn.requestDigest}) or omit it.`,
      ],
    });
  const byDigest = claimedDigest && openTurns.find((t) => digestAgrees(claimedDigest, t));
  return reject("binding", "binding.turn_not_open", message, {
    detail: { receivedTurnId: claimedTurn ?? "", openTurns: open },
    suggestions: byDigest
      ? [
          `That digest belongs to open turn ${byDigest.turnId}, not ${claimedTurn ?? "the one named"}. Copy turnId exactly: ${byDigest.turnId}.`,
        ]
      : [
          `Turn ${claimedTurn ?? "(none)"} is not open: it was already answered, discarded, or expired. Open turns are ${open.join(", ")}.`,
          "Answer one of the open turns by copying its turnId, or wait for the operator to build a new request.",
        ],
  });
}

const path = (issue: z.ZodIssue): string => issue.path.map(String).join(".") || "(root)";

/** Schema validation failed. Every issue is reported, because fixing one at a time is a round trip. */
export function schemaRejection(error: z.ZodError): ProtocolRejection {
  const issues = error.issues.slice(0, 20).map((raw) => {
    const at = path(raw);
    if (raw.code === "unrecognized_keys")
      return issue("schema.unknown_field", `Unknown field at ${at}: ${raw.keys.join(", ")}`, {
        detail: { at, fields: raw.keys },
        suggestions: [
          `Remove ${raw.keys.map((k) => `\`${k}\``).join(", ")}. A webilot/1 response rejects fields it does not define; prose for the operator belongs in the message field.`,
        ],
      });
    if (raw.code === "invalid_type" && raw.received === "undefined")
      return issue("schema.missing_field", `Missing required field at ${at}`, {
        detail: { at, expected: String(raw.expected) },
        suggestions: [
          `Add ${at} as ${String(raw.expected)}. Every response carries protocol, kind, turnId, status, summary, actions, and continuation; sessionId and requestDigest are optional.`,
        ],
      });
    if (raw.code === "invalid_union_discriminator" || raw.code === "invalid_enum_value") {
      const options = ("options" in raw ? raw.options : []).map(String);
      return issue("schema.invalid_value", `Invalid value at ${at}: ${raw.message}`, {
        detail: { at, ...(options.length ? { allowed: options } : {}) },
        suggestions: options.length ? [`Use one of: ${options.join(", ")}.`] : [],
      });
    }
    if (raw.code === "custom")
      return issue("schema.invalid_combination", raw.message, {
        detail: { at },
        suggestions: [
          "needs_context requires a request_context or request_command action; partial requires a continuation string; every other status requires continuation to be null.",
        ],
      });
    if (raw.code === "too_big" || raw.code === "too_small")
      return issue("schema.invalid_value", `Invalid value at ${at}: ${raw.message}`, {
        detail: {
          at,
          bound: String(raw.code === "too_big" ? raw.maximum : raw.minimum),
          measured: raw.type,
        },
        suggestions: [`Bring ${at} within the stated bound; protocol 1 caps this field.`],
      });
    return issue("schema.invalid_value", `Invalid value at ${at}: ${raw.message}`, {
      detail: { at },
      suggestions: [],
    });
  });
  return new ProtocolRejection("schema", issues);
}

const APPLY: Array<[RegExp, (m: RegExpExecArray) => string[]]> = [
  [
    /error: patch failed: (\S+):(\d+)/,
    (m) => [
      `The change to ${m[1]} near line ${m[2]} no longer matches the file on disk, which changed after your find text was located.`,
      `Re-read ${m[1]} with a request_context file ask around line ${m[2]} rather than re-guessing its text.`,
    ],
  ],
  [
    /error: (\S+): No such file or directory/,
    (m) => [
      `${m[1]} does not exist in the worktree. Create it with a write action, or edit a file that exists.`,
    ],
  ],
  [
    /error: (\S+): does not exist in index/,
    (m) => [
      `${m[1]} is not tracked by Git. Create it with a write action or change a tracked file instead.`,
    ],
  ],
  [
    /corrupt patch at line (\d+)/,
    () => [
      "Git found the diff the harness rendered malformed. Prefer edit actions with short verbatim find text over a patch action.",
    ],
  ],
  [
    /trailing whitespace|whitespace error/,
    () => ["The change introduces trailing whitespace. Remove it from the replacement text."],
  ],
];

/** `git apply --check` failed. Its stderr is classified where the mapping is unambiguous. */
export function gitRejection(code: number, stderr: string): ProtocolRejection {
  const trimmed = stderr.trim();
  const suggestions = APPLY.flatMap(([pattern, derive]) => {
    const match = pattern.exec(trimmed);
    return match ? derive(match) : [];
  });
  return reject("git", "git.apply_failed", `git apply check failed (${code}): ${trimmed}`, {
    detail: { exitCode: code, stderr: trimmed.slice(0, 2000) },
    suggestions: suggestions.length
      ? suggestions.slice(0, 4)
      : [
          "Copy find text verbatim from the file's current content in this chat, and keep each find short and unique.",
        ],
  });
}

const ROLE: Record<RejectionStage, string> = {
  frame: "the response was not one well-formed envelope",
  json: "the response was not parseable JSON",
  binding: "the response did not name an open turn of this session",
  budget: "the response exceeded the turn's output budget",
  schema: "the response did not satisfy the webilot/1 response schema",
  policy: "an action violated the constraints this turn was given",
  git: "the patch did not apply cleanly to the worktree",
  harness: "the harness itself could not complete the check",
};

export interface RejectionInput {
  sessionId: string;
  turnId?: string;
  requestDigest?: string;
  openTurns: OpenTurn[];
}

/**
 * The copyable notice. It repeats the identity of the turn that stays open so a corrected
 * response is bound without the operator retyping anything, and it authorizes nothing.
 */
export function rejectionEnvelope(
  rejection: ProtocolRejection,
  input: RejectionInput,
): RejectionEnvelope {
  const retry =
    rejection.stage === "harness"
      ? "No correction is required from you. The harness failed locally; the operator will act."
      : input.turnId
        ? `Your previous response was not accepted because ${ROLE[rejection.stage]}. Turn ${input.turnId} is still open. Return one corrected webilot/1 response that repeats sessionId, turnId, and requestDigest exactly and resolves every error below. Send nothing else.`
        : `Your previous response was not accepted because ${ROLE[rejection.stage]}. No turn was bound, so nothing changed. Return one corrected webilot/1 response bound to one of the open turns listed here. Send nothing else.`;
  return rejectionSchema.parse({
    protocol: "webilot/1",
    kind: "rejection",
    sessionId: input.sessionId,
    turnId: input.turnId ?? null,
    requestDigest: input.requestDigest ?? null,
    stage: rejection.stage,
    errors: rejection.issues.slice(0, 20),
    openTurns: input.openTurns.map((t) => ({
      turnId: t.turnId,
      requestDigest: t.requestDigest,
    })),
    retry,
  });
}

/**
 * Carried into the next request as evidence so a model that never saw the notice still learns
 * what the harness refused. Evidence, not instruction: it is locally derived and authorizes
 * nothing, and it is dropped as soon as the turn it describes is resolved or discarded.
 */
export function rejectionContextItem(
  stored: StoredRejection,
  index: number,
  /** The turn the request carrying this item allocates; the one the model must answer now. */
  turnId: string,
): ContextItem | undefined {
  const envelope = stored.envelope;
  if (envelope.stage === "harness") return undefined;
  const content = [
    stored.turnId
      ? `Your response to turn ${stored.turnId} was refused by the harness. This message is turn ${turnId}: answer it with turnId ${turnId}, not ${stored.turnId}, and fold any correction into that answer.`
      : `A response was refused by the harness before it could be bound to a turn. This message is turn ${turnId}: answer it with turnId ${turnId}.`,
    ...envelope.errors.flatMap((error) => [
      `- ${error.code}: ${error.message}`,
      ...error.suggestions.map((s) => `    ${s}`),
    ]),
    "Do not repeat the refused shape. This refusal is reported once.",
  ].join("\n");
  return {
    id: `rejection-${index}`,
    kind: "evidence",
    label: `rejection:${stored.turnId ?? "unbound"}`,
    content,
    priority: 92,
    estimatedTokens: estimateTokens(content),
  };
}
