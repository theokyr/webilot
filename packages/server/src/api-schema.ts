import { z } from "zod";

// Strict everywhere, mirroring packages/domain/src/protocol.ts:3: an unknown field in a body
// aimed at this process is a mistake worth naming, not something to silently drop.
const strict = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();
const rev = { rev: z.number().int().nonnegative() };
const label = z.string().min(1).max(200);
const spec = z.string().min(1).max(2000);

export const revBody = strict({ ...rev });
export const createSession = strict({ ...rev, name: label.optional() });
export const resumeSession = strict({ ...rev, query: label });
export const copySession = strict({ ...rev, name: label.optional() });
// A full identifier, never a prefix or a name: unlocking is destructive to another process's
// claim, and a query that resolved to the wrong session would break the wrong lock.
export const unlockSession = strict({ ...rev, sessionId: z.string().regex(/^[0-9a-f]{32}$/) });
export const setName = strict({ ...rev, name: label });
export const setTask = strict({ ...rev, task: z.string().max(20000) });
export const setCriteria = strict({ ...rev, criteria: z.array(z.string().max(2000)).max(64) });
export const setSystemPrompt = strict({ ...rev, systemPrompt: z.string().max(2000) });
export const setTemplate = strict({
  ...rev,
  template: z.enum(["implement", "investigate", "explain", "repair-patch", "review", "compact"]),
});
export const addContext = strict({ ...rev, spec });
export const addStructuredContext = z.discriminatedUnion("mode", [
  strict({ ...rev, mode: z.literal("whole"), path: spec }),
  strict({
    ...rev,
    mode: z.literal("range"),
    path: spec,
    start: z.number().int().min(1),
    end: z.number().int().min(1).nullable(),
  }),
]);
export const removeContext = strict({ ...rev, value: spec });
export const addSkill = strict({ ...rev, name: label });
export const removeSkill = strict({ ...rev, name: label });
export const labelTurn = strict({ ...rev, destination: z.string().max(120) });
export const discardTurn = strict({ ...rev, reason: z.string().min(1).max(280).optional() });
// Uncapped beyond the 4 MiB body cap: the raw candidate is evidence and must reach the store
// exactly as the operator pasted it.
export const receive = strict({ ...rev, raw: z.string().min(1) });
export const grantAsk = strict({ ...rev, spec: spec.optional() });
export const denyAsk = strict({
  ...rev,
  refusal: z.enum([
    "declined",
    "not_found",
    "unsafe_path",
    "too_large",
    "budget",
    "duplicate",
    "not_allowlisted",
  ]),
});
export const attachOutput = strict({
  ...rev,
  stdout: z.string(),
  stderr: z.string(),
  exitCode: z.number().int(),
});
export const runCommand = strict({
  ...rev,
  argv: z.array(z.string().min(1)).min(1).max(64),
});
export const armHandoff = strict({ ...rev, on: z.boolean() });
