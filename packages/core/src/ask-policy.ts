import {
  estimateTokens,
  normalizeRepositoryPath,
  normalizeSearchScope,
  selectionLabel,
} from "./context.js";
import { inspectArgv } from "./command-policy.js";
import { reject, type ProtocolRejection } from "./rejection.js";
import type {
  AskEntry,
  ContextAsk,
  ContextItem,
  Refusal,
  RequestCommandAction,
  RequestContextAction,
  SourceSelection,
} from "@webilot/domain";

export type NormalizedAsk = Extract<ContextAsk, { ask: string }>;
export interface AskResolution {
  entry: AskEntry;
  selection?: SourceSelection;
  query?: { query: string; scope?: string };
}

const GLOB = /[*?[\]{}]/;

export const askId = (turnId: string, actionIndex: number, askIndex: number): string =>
  `${turnId}.${actionIndex}.${askIndex}`;

// The legacy path is taken verbatim. Its "path:1-2" grammar is the exact ambiguity typed asks
// removed, so re-splitting it on a colon here would be guessing at a path.
export function normalizeAsk(ask: ContextAsk): NormalizedAsk {
  return "ask" in ask ? ask : { ask: "file", path: ask.path, reason: ask.reason };
}

function selectionFor(path: string, start?: number, end?: number | null): SourceSelection {
  const normalized = normalizeRepositoryPath(path);
  if (start === undefined) return { path: normalized };
  if (end === undefined) return { path: normalized, start, end: start };
  if (end !== null && end < start) throw new Error(`Ask range end precedes start: ${path}`);
  return { path: normalized, start, end };
}

export function resolveContextAsks(
  turnId: string,
  actionIndex: number,
  action: RequestContextAction,
  selections: SourceSelection[],
  // Labels of source items the bound request itself packed. Comparing against a generated label
  // polices a claim — it can only refuse an ask, never authorize one — so the turn that already
  // carried a file refuses a re-ask for it even after the staged selection was consumed.
  suppliedLabels: ReadonlySet<string> = new Set(),
): AskResolution[] {
  const selected = new Set(selections.map(selectionLabel));
  return action.requests.map((raw, askIndex) => {
    // A model-supplied identifier is ignored; position in the accepted envelope is the identity.
    const ask = normalizeAsk(raw);
    const base = { id: askId(turnId, actionIndex, askIndex), turnId, reason: ask.reason };
    if (ask.ask === "search") {
      let scope: string | undefined;
      try {
        scope = ask.scope === undefined ? undefined : normalizeSearchScope(ask.scope);
      } catch {
        return {
          entry: {
            ...base,
            kind: "search",
            display: `search ${JSON.stringify(ask.query)} with unsafe scope`,
            status: "refused",
            refusal: "unsafe_path",
          },
        };
      }
      return {
        entry: {
          ...base,
          kind: "search",
          display: `search ${JSON.stringify(ask.query)}${scope ? ` in ${scope}` : ""}`,
          status: "pending",
        },
        query: { query: ask.query, ...(scope === undefined ? {} : { scope }) },
      };
    }
    const refuse = (refusal: Refusal, display: string): AskResolution => ({
      entry: { ...base, kind: "file", display, status: "refused", refusal },
    });
    // A glob names no single file, and expanding one would disclose whatever it happened to
    // match. Globs are a search scope only, because a search returns coordinates, not content.
    if (GLOB.test(ask.path)) return refuse("unsafe_path", `glob is not a file ask: ${ask.path}`);
    let selection: SourceSelection;
    try {
      selection = selectionFor(ask.path, ask.start, ask.end);
    } catch (e) {
      return refuse("unsafe_path", (e as Error).message);
    }
    const display = selectionLabel(selection);
    if (selected.has(display) || suppliedLabels.has(display)) return refuse("duplicate", display);
    return { entry: { ...base, kind: "file", display, status: "pending" }, selection };
  });
}

export function resolveCommandAsk(
  turnId: string,
  actionIndex: number,
  action: RequestCommandAction,
): AskResolution {
  const decision = inspectArgv(action.argv);
  return {
    entry: {
      id: askId(turnId, actionIndex, 0),
      turnId,
      kind: "command",
      // Rendered as JSON so the vector is never shown as a shell string it was never parsed from.
      display: JSON.stringify(action.argv),
      reason: action.purpose,
      status: decision.allowed ? "pending" : "refused",
      ...(decision.allowed ? {} : { refusal: "not_allowlisted" as const }),
    },
  };
}

/** Ask outcomes the model has not been told yet: each refusal or lapse is reported exactly once. */
export function unreportedOutcomes(ledger: AskEntry[]): AskEntry[] {
  return ledger.filter(
    (e) => (e.status === "refused" || e.status === "lapsed") && e.carriedIn === undefined,
  );
}

function outcome(entry: AskEntry): string {
  if (entry.status === "lapsed")
    return "not answered: the operator sent the next message without granting it. Ask again only if you still need it.";
  switch (entry.refusal) {
    case "duplicate":
      return "not attached again: it was already in that turn's own context. Read it from there.";
    case "unsafe_path":
      return "refused: not a single safe repository path (a glob, traversal, or an inverted range).";
    case "not_allowlisted":
      return "refused: the argument vector fails the harness's command policy.";
    default:
      return `refused by the operator (${entry.refusal ?? "declined"}). Do not repeat this ask.`;
  }
}

/**
 * The once-only report of asks that were refused or went unanswered. Grants are not listed: a
 * grant shows up as the source item it attached. Nothing here is carried twice, so a long session
 * never accumulates stale "do not ask" instructions about files whose content has since changed.
 */
export function outcomesItem(entries: AskEntry[], index: number): ContextItem | undefined {
  if (!entries.length) return undefined;
  const turnId = entries.reduce((a, b) => (Number(b.turnId) > Number(a.turnId) ? b : a)).turnId;
  const content = [
    "What became of asks from your earlier replies that were not granted. Each is reported once.",
    ...entries.map((e) => `- ${e.turnId} ${e.kind}: ${e.display} — ${outcome(e)}`),
  ].join("\n");
  return {
    id: `asks-${index}`,
    kind: "evidence",
    label: `asks:${turnId}`,
    content,
    priority: 80,
    estimatedTokens: estimateTokens(content),
  };
}

export function validateCoveredTurns(
  claimed: string[],
  supplied: string[],
): ProtocolRejection | undefined {
  const have = new Set(supplied);
  const missing = claimed.find((turnId) => !have.has(turnId));
  if (missing === undefined) return undefined;
  return reject(
    "policy",
    "compaction.turn_not_supplied",
    `Compaction claims turn ${missing}, which was not supplied in the packed turn history`,
    {
      detail: { claimed, supplied },
      suggestions: [
        supplied.length
          ? `coveredTurns may name only the turns packed as history evidence: ${supplied.join(", ")}. Remove ${missing}.`
          : "No turn history was packed for this turn, so no compaction can be claimed. Return a note action instead.",
      ],
    },
  );
}
