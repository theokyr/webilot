import { z } from "zod";

/**
 * The third `webilot/1` envelope. A request is harness-authored and a response is model-authored;
 * a rejection is harness-authored and describes, in the same wire language, exactly why a
 * candidate response was refused and what a corrected one must change.
 *
 * It carries no authority: it names no new path, grants no ask, and advances no turn. The turn it
 * names is still open, so a corrected response repeats that turn's identity fields verbatim.
 */
const strict = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();

/**
 * The boundary that refused the candidate, ordered as the receive path evaluates them.
 * `budget` is retired: an over-budget response is now accepted with a warning rather than
 * refused. It stays in the set so envelopes persisted by earlier sessions still parse.
 */
export const REJECTION_STAGES = [
  "frame",
  "json",
  "binding",
  "budget",
  "schema",
  "policy",
  "git",
  "harness",
] as const;
export type RejectionStage = (typeof REJECTION_STAGES)[number];

/**
 * Enumerated so a model can branch on the failure without parsing prose, and so the set a
 * harness may emit stays auditable. Codes are additive within `webilot/1`.
 */
export const REJECTION_CODES = [
  // frame
  "frame.not_json_object",
  "frame.fence_not_exact",
  "frame.truncated",
  // json
  "json.parse_failed",
  // binding
  "binding.identity_missing",
  "binding.session_mismatch",
  "binding.turn_not_open",
  "binding.digest_mismatch",
  "binding.no_open_turns",
  // budget — retired, never emitted; kept so older persisted envelopes still parse
  "budget.output_tokens_exceeded",
  // schema
  "schema.unknown_field",
  "schema.missing_field",
  "schema.invalid_value",
  "schema.invalid_combination",
  // policy
  "patch.incomplete",
  "patch.malformed_diff",
  "patch.hunk_counts_mismatch",
  "patch.unsupported_change",
  "patch.path_unauthorized",
  "patch.file_count_exceeded",
  "patch.size_exceeded",
  "patch.empty",
  "patch.path_refused",
  // edit
  "edit.not_found",
  "edit.ambiguous",
  "edit.invalid",
  "compaction.turn_not_supplied",
  // git
  "git.apply_failed",
  // harness: not the model's fault, and reported as such
  "harness.request_unreadable",
  "harness.internal",
] as const;
export type RejectionCode = (typeof REJECTION_CODES)[number];

/** Locally derived facts. Every value is already known to the chat or comes from the harness. */
export const rejectionDetailSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.array(z.string())]),
);

export const rejectionIssueSchema = strict({
  code: z.enum(REJECTION_CODES),
  message: z.string().min(1),
  detail: rejectionDetailSchema.optional(),
  /**
   * Emitted only where the harness can derive the correction from what it already holds. An
   * empty array is the honest answer when it cannot, and is never padded with a guess.
   */
  suggestions: z.array(z.string().min(1)).max(8),
});

export const rejectionSchema = strict({
  protocol: z.literal("webilot/1"),
  kind: z.literal("rejection"),
  sessionId: z.string().min(1),
  /** Null when no open turn could be bound; `openTurns` then names the ones that exist. */
  turnId: z
    .string()
    .regex(/^(?:\d{4}|\d{5,})$/)
    .nullable(),
  requestDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  stage: z.enum(REJECTION_STAGES),
  errors: z.array(rejectionIssueSchema).min(1).max(20),
  openTurns: z
    .array(
      strict({
        turnId: z.string().regex(/^(?:\d{4}|\d{5,})$/),
        requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    )
    .max(64),
  retry: z.string().min(1),
});

/**
 * The most recent refusal, as the session projection keeps it. It is cleared when the turn it
 * describes is accepted, discarded, or expired, so it never outlives the turn it can still help.
 */
export interface StoredRejection {
  /** The turn that stayed open, when one bound. */
  turnId?: string;
  at: string;
  envelope: RejectionEnvelope;
  /** The built request that carried it to the model. It is carried once, then only shown locally. */
  carriedIn?: string;
}

export type RejectionEnvelope = z.infer<typeof rejectionSchema>;
export type RejectionIssue = z.infer<typeof rejectionIssueSchema>;
export type RejectionDetail = z.infer<typeof rejectionDetailSchema>;
