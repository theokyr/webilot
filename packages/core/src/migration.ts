/**
 * Chat migration: converting another harness's persisted conversations into Webilot sessions.
 *
 * The shape is deliberately split in two. A `ChatMigrationSource` is harness-specific and lives
 * in infra: it knows where a foreign harness keeps its transcripts and how to read them, and it
 * reduces each conversation to the neutral `ForeignChatSession` below, keeping what converts and
 * naming what does not. Everything after that neutral model is shared: conversion to digest-valid
 * envelopes and persistence through the session store are the same for every source harness, so
 * supporting a new one means writing only a new source.
 *
 * An imported turn is an honest record of a conversation that happened elsewhere, not a replay of
 * the Webilot protocol. Its request and response artifacts are internally consistent — the digest
 * is computed over the request that is actually persisted — but every event the import appends is
 * marked `imported: true`, the template body says the turn was converted, and content the source
 * kept opaque (reasoning traces, tool internals, images) is represented by a short note rather
 * than reconstructed. Nothing is invented: what did not survive conversion is named as missing.
 */
import {
  NOTE_LIMIT,
  requestSchema,
  responseSchema,
  type RequestEnvelope,
  type ResponseAction,
  type ResponseEnvelope,
} from "@webilot/domain";
import { canonicalize, sha256 } from "./canonical.js";
import type { SessionStorePort } from "./ports.js";

/** A piece of one foreign response: either prose that converts, or a named thing that does not. */
export type ForeignPart = { kind: "prose"; text: string } | { kind: "omitted"; label: string };
export interface ForeignTurn {
  /** The operator's own message, verbatim. */
  userText: string;
  /** The response reduced to convertible prose and named omissions, in source order. */
  parts: ForeignPart[];
  /** ISO time the source recorded for this exchange, when it recorded one. */
  at?: string;
}
export interface ForeignChatSession {
  harness: string;
  sourceSessionId: string;
  sourcePath: string;
  title?: string;
  createdAt?: string;
  turns: ForeignTurn[];
}
/** A harness-specific reader. Implementations live in infra; core never touches their storage. */
export interface ChatMigrationSource {
  /** Stable identifier recorded as provenance, e.g. "vscode-copilot". */
  readonly harness: string;
  /** Human-readable name for reporting, e.g. "GitHub Copilot Chat". */
  readonly label: string;
  /** Foreign conversations attributable to this repository, parsed best-effort. */
  discover(repositoryRoot: string): Promise<ForeignChatSession[]>;
}

/**
 * The template body every imported request carries. It is not one of the built-in templates on
 * purpose: a rendering that maps template bodies back to identifiers falls through to its generic
 * label, and nobody mistakes the turn for one this harness built.
 */
export const IMPORTED_TEMPLATE =
  "Imported conversation. This turn was converted from another harness's transcript; " +
  "the original instructions are not part of the webilot protocol.";

const turnLabel = (turn: number): string => turn.toString().padStart(4, "0");

/** Splits prose on a character budget without severing a surrogate pair at the boundary. */
function chunkText(text: string, limit: number): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = limit;
    const edge = rest.charCodeAt(cut - 1);
    if (edge >= 0xd800 && edge <= 0xdbff) cut--;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/** Consecutive omissions collapse into one note; repeats of a label are counted, not repeated. */
function omissionNote(labels: string[]): string {
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  const listed = [...counts.entries()]
    .map(([label, n]) => (n > 1 ? `${label} ×${n}` : label))
    .join("; ");
  return `[imported] Not converted from the source transcript: ${listed}.`;
}

function summaryOf(parts: ForeignPart[]): string {
  for (const part of parts) {
    if (part.kind !== "prose") continue;
    const line = part.text
      .split("\n")
      .map((x) => x.trim())
      .find(Boolean);
    if (line) return line.length > 160 ? `${line.slice(0, 159)}…` : line;
  }
  return "(imported turn)";
}

export interface ConvertedTurn {
  turnId: string;
  request: RequestEnvelope;
  /** Absent when the source held no response at all for this exchange. */
  response?: ResponseEnvelope;
}

/** A turn carrying neither an operator message nor any response content imports as nothing. */
export const contentful = (turn: ForeignTurn): boolean =>
  turn.userText.trim().length > 0 ||
  turn.parts.some((p) => (p.kind === "prose" ? p.text.trim().length > 0 : true));

/**
 * One foreign exchange as a digest-valid request/response artifact pair. Both are parsed against
 * the strict schemas before they are returned, so nothing unrenderable is ever persisted.
 */
export function convertForeignTurn(
  sessionId: string,
  turnNumber: number,
  turn: ForeignTurn,
  repositoryRootName: string,
): ConvertedTurn {
  const turnId = turnLabel(turnNumber);
  const digestless = {
    protocol: "webilot/1" as const,
    kind: "request" as const,
    sessionId,
    turnId,
    template: IMPORTED_TEMPLATE,
    task: turn.userText,
    acceptanceCriteria: [],
    repository: {
      rootName: repositoryRootName,
      // The source did not record a branch or a dirty flag, and inventing either would put a
      // fact in the digest that nothing observed. Empty and clean assert the least.
      branch: "",
      dirty: false,
    },
    // The schema requires positive limits; no historical value exists, so the smallest ones,
    // asserting nothing about what the source conversation was allowed to do.
    constraints: { maxFiles: 1, maxOutputTokens: 1, allowedPaths: [], forbiddenActions: [] },
    context: [],
  };
  const request = requestSchema.parse({
    ...digestless,
    requestDigest: sha256(canonicalize(digestless)),
  });
  const actions: ResponseAction[] = [];
  let omitted: string[] = [];
  const flush = (): void => {
    if (!omitted.length) return;
    actions.push({ type: "note", text: omissionNote(omitted) });
    omitted = [];
  };
  for (const part of turn.parts) {
    if (part.kind === "omitted") {
      omitted.push(part.label);
      continue;
    }
    if (!part.text.trim()) continue;
    flush();
    for (const chunk of chunkText(part.text, NOTE_LIMIT))
      actions.push({ type: "note", text: chunk });
  }
  flush();
  if (!turn.parts.length) return { turnId, request };
  const response = responseSchema.parse({
    protocol: "webilot/1",
    kind: "response",
    sessionId,
    turnId,
    requestDigest: request.requestDigest,
    status: "complete",
    summary: summaryOf(turn.parts),
    actions,
    continuation: null,
  });
  return { turnId, request, response };
}

export interface ImportedSession {
  sessionId: string;
  name: string;
  turns: number;
}
export interface ImportReport {
  harness: string;
  imported: ImportedSession[];
  /** Sessions whose provenance already exists locally. A re-run imports nothing twice. */
  skippedExisting: number;
  /** Sessions with no contentful turn; an empty panel open is not a conversation. */
  skippedEmpty: number;
}

const provenanceKey = (harness: string, sourceSessionId: string): string =>
  `${harness}\u0000${sourceSessionId}`;

function sessionName(foreign: ForeignChatSession, taken: Set<string>): string {
  const firstLine = foreign.turns
    .map(
      (t) =>
        t.userText
          .split("\n")
          .map((x) => x.trim())
          .find(Boolean) ?? "",
    )
    .find(Boolean);
  const base =
    foreign.title?.trim() ||
    (firstLine ? (firstLine.length > 60 ? `${firstLine.slice(0, 59)}…` : firstLine) : "") ||
    `imported-${foreign.sourceSessionId.slice(0, 8)}`;
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base} (${n})`;
  taken.add(name);
  return name;
}

/**
 * Persists foreign conversations as Webilot sessions through the store, one session per source
 * conversation. Idempotent by provenance: a source whose harness and session identifier are
 * already recorded on any loadable session is skipped, so re-running the import converges.
 */
export async function importForeignSessions(
  store: SessionStorePort,
  foreignSessions: ForeignChatSession[],
  repositoryRootName: string,
): Promise<ImportReport> {
  const harness = foreignSessions[0]?.harness ?? "unknown";
  const report: ImportReport = { harness, imported: [], skippedExisting: 0, skippedEmpty: 0 };
  const summaries = await store.summaries();
  const existing = new Set<string>();
  const taken = new Set<string>();
  for (const summary of summaries) {
    if (summary.state?.importedFrom)
      existing.add(
        provenanceKey(
          summary.state.importedFrom.harness,
          summary.state.importedFrom.sourceSessionId,
        ),
      );
    if (summary.state?.name) taken.add(summary.state.name);
  }
  for (const foreign of foreignSessions) {
    if (existing.has(provenanceKey(foreign.harness, foreign.sourceSessionId))) {
      report.skippedExisting++;
      continue;
    }
    const turns = foreign.turns.filter(contentful);
    if (!turns.length) {
      report.skippedEmpty++;
      continue;
    }
    const name = sessionName(foreign, taken);
    const state = await store.create(name);
    try {
      state.importedFrom = {
        harness: foreign.harness,
        sourceSessionId: foreign.sourceSessionId,
        sourcePath: foreign.sourcePath,
        importedAt: new Date().toISOString(),
        ...(foreign.title ? { sourceTitle: foreign.title } : {}),
        ...(foreign.createdAt ? { sourceCreatedAt: foreign.createdAt } : {}),
      };
      state.task = turns[0]!.userText;
      await store.commit(state, {
        type: "session_imported",
        harness: foreign.harness,
        sourceSessionId: foreign.sourceSessionId,
        sourcePath: foreign.sourcePath,
        turns: turns.length,
        ...(foreign.createdAt ? { sourceCreatedAt: foreign.createdAt } : {}),
      });
      for (const [index, turn] of turns.entries()) {
        const converted = convertForeignTurn(state.sessionId, index + 1, turn, repositoryRootName);
        // Requests are minified like the engine's own, so disclosure byte counts stay honest.
        await store.artifact(
          state.sessionId,
          `${converted.turnId}_request.json`,
          JSON.stringify(converted.request),
        );
        state.nextTurn = index + 2;
        await store.commit(state, {
          type: "request_built",
          turnId: converted.turnId,
          requestDigest: converted.request.requestDigest,
          included: [],
          omitted: [],
          imported: true,
          ...(turn.at ? { sourceTimestamp: turn.at } : {}),
        });
        if (!converted.response) continue;
        await store.artifact(
          state.sessionId,
          `${converted.turnId}_response.json`,
          `${JSON.stringify(converted.response, null, 2)}\n`,
        );
        await store.commit(state, {
          type: "response_accepted",
          turnId: converted.turnId,
          status: converted.response.status,
          resolvedStale: false,
          patchPaths: [],
          imported: true,
          ...(turn.at ? { sourceTimestamp: turn.at } : {}),
        });
      }
      existing.add(provenanceKey(foreign.harness, foreign.sourceSessionId));
      report.imported.push({ sessionId: state.sessionId, name, turns: turns.length });
    } finally {
      await store.release();
    }
  }
  return report;
}
