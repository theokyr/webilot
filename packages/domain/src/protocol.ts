import { z } from "zod";

const strict = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();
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
const noteAction = strict({ type: z.literal("note"), text: z.string().min(1) });
export const actionSchema = z.discriminatedUnion("type", [
  patchAction,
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
export type RequestContextAction = z.infer<typeof requestContextAction>;
export type RequestCommandAction = z.infer<typeof requestCommandAction>;
export type CompactionAction = z.infer<typeof compactionAction>;
