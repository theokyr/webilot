import { z } from "zod";
import { REFUSALS, type ClientCommand, type ClientQuery } from "./contract.js";

/**
 * Commands and queries arrive over a network boundary, so they are parsed rather than trusted.
 * Unknown fields are refused, as everywhere else on the harness's edges.
 */
const strict = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();
const confirmed = z.boolean().optional();
const token = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .optional();
const turnId = z.string().regex(/^(?:\d{4}|\d{5,})$/);
const text = z.string().max(4 * 1024 * 1024);
const refusal = z.enum(REFUSALS.map((entry) => entry.value) as [string, ...string[]]);

export const commandSchema = z.discriminatedUnion("type", [
  strict({ type: z.literal("send"), text, confirmed, token }),
  strict({ type: z.literal("setTask"), text: z.string().max(64 * 1024) }),
  strict({ type: z.literal("accept"), raw: text }),
  strict({ type: z.literal("setCriteria"), lines: z.array(z.string().max(2000)).max(50) }),
  strict({ type: z.literal("setSystemPrompt"), text: z.string().max(2000) }),
  strict({ type: z.literal("setTemplate"), id: z.string().max(64) }),
  strict({ type: z.literal("setSkills"), names: z.array(z.string().max(200)).max(200) }),
  strict({
    type: z.literal("attach"),
    paths: z.array(z.string().min(1).max(4096)).min(1).max(5000),
    range: strict({
      start: z.number().int().positive(),
      end: z.number().int().positive().nullable(),
    }).optional(),
    confirmed,
  }),
  strict({ type: z.literal("syncFiles"), paths: z.array(z.string().min(1).max(4096)).max(5000) }),
  strict({
    type: z.literal("removeChip"),
    value: z.string().min(1).max(4096),
    kind: z.enum(["source", "skill"]),
  }),
  strict({ type: z.literal("clearContext") }),
  strict({ type: z.literal("copyTurn"), turnId, confirmed }),
  strict({ type: z.literal("discardTurn"), turnId, confirmed }),
  strict({ type: z.literal("applyPatch"), confirmed, token }),
  strict({ type: z.literal("grantAsk"), id: z.string().min(1).max(64) }),
  strict({ type: z.literal("grantAllAsks") }),
  strict({ type: z.literal("acceptAllAsks") }),
  strict({
    type: z.literal("grantAskHit"),
    id: z.string().min(1).max(64),
    path: z.string().min(1).max(4096),
    line: z.number().int().positive(),
  }),
  strict({ type: z.literal("searchAsk"), id: z.string().min(1).max(64) }),
  strict({ type: z.literal("denyAsk"), id: z.string().min(1).max(64), reason: refusal }),
  strict({ type: z.literal("copyRejection") }),
  strict({ type: z.literal("dismissRejection") }),
  strict({ type: z.literal("newChat"), confirmed }),
  strict({ type: z.literal("switchSession"), id: z.string().min(1).max(200) }),
  strict({ type: z.literal("armHandoff"), on: z.boolean() }),
  strict({ type: z.literal("importCopilotChat") }),
]);

export const querySchema = z.discriminatedUnion("type", [
  strict({
    type: z.literal("files"),
    query: z.string().max(500),
    limit: z.number().int().positive().max(2000).optional(),
    offset: z.number().int().nonnegative().optional(),
  }),
  strict({ type: z.literal("allFiles") }),
  strict({ type: z.literal("tree"), dir: z.string().max(4096) }),
  strict({ type: z.literal("skills") }),
  strict({ type: z.literal("sessions") }),
  strict({ type: z.literal("patchFiles") }),
]);

// Compile-time proof the schemas and the contract describe the same messages.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const commandsAgree: Same<z.infer<typeof commandSchema>["type"], ClientCommand["type"]> = true;
const queriesAgree: Same<z.infer<typeof querySchema>["type"], ClientQuery["type"]> = true;
void commandsAgree;
void queriesAgree;

export function parseCommand(value: unknown): ClientCommand {
  return commandSchema.parse(value) as ClientCommand;
}
export function parseQuery(value: unknown): ClientQuery {
  return querySchema.parse(value) as ClientQuery;
}
