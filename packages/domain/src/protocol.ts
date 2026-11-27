import { z } from "zod";

const strict = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();
/** Operator-facing prose is byte-capped like every other model-authored string shown locally. */
export const MESSAGE_LIMIT = 4000;
export const NOTE_LIMIT = 20000;
const identity = {
  protocol: z.literal("webilot/1"),
  sessionId: z.string().min(1),
  turnId: z.string().regex(/^(?:\d{4}|\d{5,})$/),
  requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
};

export const contextItemSchema = strict({
  id: z.string().min(1),
  kind: z.enum(["instruction", "source", "evidence"]),
  label: z.string().min(1),
  content: z.string(),
  priority: z.number().int(),
  estimatedTokens: z.number().int().nonnegative(),
});
export const requestSchema = strict({
  ...identity,
  kind: z.literal("request"),
  template: z.string(),
  task: z.string(),
  acceptanceCriteria: z.array(z.string()),
  repository: strict({ rootName: z.string(), branch: z.string(), dirty: z.boolean() }),
  constraints: strict({
    maxFiles: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive(),
    allowedPaths: z.array(z.string()),
    forbiddenActions: z.array(z.string()),
  }),
  context: z.array(contextItemSchema),
});
const patchAction = strict({
  type: z.literal("patch"),
  summary: z.string(),
  unifiedDiff: z.string().min(1),
});
/**
 * Edits name the text to change instead of its coordinates. The harness locates each `find` in
 * the current file, computes the unified diff itself, and validates that diff exactly as it would
 * a model-written one, so a model never has to count hunk lines or reproduce context bytes.
 */
export const EDITS_PER_ACTION = 50;
const editAction = strict({
  type: z.literal("edit"),
  path: z.string().min(1),
  summary: z.string(),
  edits: z
    .array(strict({ find: z.string().min(1), replace: z.string() }))
    .min(1)
    .max(EDITS_PER_ACTION),
});
const writeAction = strict({
  type: z.literal("write"),
  path: z.string().min(1),
  summary: z.string(),
  content: z.string(),
});
const deleteAction = strict({
  type: z.literal("delete"),
  path: z.string().min(1),
  summary: z.string(),
});
const askFile = strict({
  ask: z.literal("file"),
  path: z.string().min(1),
  start: z.number().int().positive().optional(),
  end: z.number().int().positive().nullable().optional(),
  reason: z.string().min(1).max(280),
});
const askSearch = strict({
  ask: z.literal("search"),
  query: z.string().min(1).max(200),
  scope: z.string().min(1).max(120).optional(),
  reason: z.string().min(1).max(280),
});
// Retained so artifacts persisted before typed asks existed still re-parse; normalized at receipt.
const legacyAsk = strict({ path: z.string().min(1), reason: z.string().min(1) });
const contextAsk = z.union([z.discriminatedUnion("ask", [askFile, askSearch]), legacyAsk]);
const requestContextAction = strict({
  type: z.literal("request_context"),
  requests: z.array(contextAsk).min(1).max(5),
});
const requestCommandAction = strict({
  type: z.literal("request_command"),
  argv: z.array(z.string().min(1)).min(1).max(24),
  purpose: z.string().min(1).max(280),
  expect: z.enum(["stdout", "stderr", "both", "exit_code"]),
});
const compactionAction = strict({
  type: z.literal("compaction"),
  digest: z.string().min(1).max(20000),
  coveredTurns: z
    .array(z.string().regex(/^(?:\d{4}|\d{5,})$/))
    .min(1)
    .max(200),
});
const commandAction = strict({
  type: z.literal("suggest_command"),
  command: z.string().min(1),
  purpose: z.string().min(1),
});
// A note carries model prose for the operator. `message` is an accepted spelling of the same
// field rather than a second one: models name it that way constantly, and refusing a whole
// envelope over the noun costs a round trip and teaches nothing. Exactly one of the two is
// required, and `noteText` is the only way the rest of the system reads it.
const noteAction = strict({
  type: z.literal("note"),
  text: z.string().min(1).max(NOTE_LIMIT).optional(),
  message: z.string().min(1).max(NOTE_LIMIT).optional(),
});
export const actionSchema = z.discriminatedUnion("type", [
  patchAction,
  editAction,
  writeAction,
  deleteAction,
  requestContextAction,
  requestCommandAction,
  compactionAction,
  commandAction,
  noteAction,
]);
export const responseSchema = strict({
  ...identity,
  kind: z.literal("response"),
  status: z.enum(["complete", "needs_context", "partial"]),
  summary: z.string(),
  /**
   * Optional prose addressed to the operator: the sentence that would accompany a question, a
   * caveat, or a hand-back. It is model-authored and untrusted, authorizes nothing, and is
   * rendered as chat rather than as a harness statement. `summary` stays the one-line headline.
   */
  message: z.string().min(1).max(MESSAGE_LIMIT).optional(),
  actions: z.array(actionSchema),
  continuation: z.string().min(1).nullable(),
}).superRefine((value, ctx) => {
  if (
    value.status === "needs_context" &&
    !value.actions.some((a) => a.type === "request_context" || a.type === "request_command")
  )
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "needs_context requires request_context or request_command",
    });
  for (const [index, action] of value.actions.entries()) {
    if (action.type !== "note") continue;
    const given = [action.text, action.message].filter((x) => x !== undefined).length;
    if (given !== 1)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["actions", index],
        message: "a note carries exactly one of text or message",
      });
  }
  if (value.status === "partial" && value.continuation === null)
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "partial requires continuation" });
  if (value.status !== "partial" && value.continuation !== null)
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "continuation is only valid for partial",
    });
});

export type RequestEnvelope = z.infer<typeof requestSchema>;
export type ResponseEnvelope = z.infer<typeof responseSchema>;
export type ContextItem = z.infer<typeof contextItemSchema>;
export type ResponseAction = z.infer<typeof actionSchema>;
export type ContextAsk = z.infer<typeof contextAsk>;
export type PatchAction = z.infer<typeof patchAction>;
export type EditAction = z.infer<typeof editAction>;
export type WriteAction = z.infer<typeof writeAction>;
export type DeleteAction = z.infer<typeof deleteAction>;
/** Every action that changes files; the harness turns them, in order, into one checked diff. */
export type ChangeAction = PatchAction | EditAction | WriteAction | DeleteAction;
export const isChangeAction = (action: ResponseAction): action is ChangeAction =>
  action.type === "patch" ||
  action.type === "edit" ||
  action.type === "write" ||
  action.type === "delete";
export type RequestContextAction = z.infer<typeof requestContextAction>;
export type RequestCommandAction = z.infer<typeof requestCommandAction>;
export type CompactionAction = z.infer<typeof compactionAction>;
export type NoteAction = z.infer<typeof noteAction>;
/** The one reader of a note's body. Which spelling arrived is a transport detail, not a meaning. */
export const noteText = (action: NoteAction): string => action.text ?? action.message ?? "";
