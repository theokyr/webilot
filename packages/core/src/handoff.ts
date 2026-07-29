import { estimateTokens, selectionLabel } from "./context.js";
import type { Compaction, ContextItem, SessionEvent, SourceSelection } from "@webilot/domain";

/**
 * A prior turn's accepted response reduced to the facts a handoff may carry. Diff text is
 * deliberately absent: a handoff must never move patch content into a chat that could not
 * have authorized it.
 */
export interface HandoffResponse {
  turnId: string;
  status: string;
  summary: string;
  patchPaths: string[];
}
export interface HandoffInput {
  sessionId: string;
  throughTurnId: string;
  events: SessionEvent[];
  responses: HandoffResponse[];
  compactions: Compaction[];
  task: string;
  selections: SourceSelection[];
  skills: string[];
}
export interface HandoffItem {
  content: string;
  estimatedTokens: number;
  detailLevel: 1 | 2 | 3 | 4;
}

const num = (turnId: string): number => Number(turnId);
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
function cap(text: string, limit: number): string {
  const value = text.trim();
  if (value.length <= limit) return value;
  const cut = value.slice(0, limit);
  const stop = Math.max(cut.lastIndexOf("."), cut.lastIndexOf("!"), cut.lastIndexOf("?"));
  return `${(stop > limit / 4 ? cut.slice(0, stop + 1) : cut).trimEnd()} [...]`;
}
function quote(text: string, limit: number, citation: string): string {
  const body = cap(text, limit)
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return `${body}\n(quoted from ${citation})`;
}

function render(input: HandoffInput, level: 1 | 2 | 3 | 4): string {
  const sid = input.sessionId.slice(0, 8);
  const built = input.events.filter((e) => e.type === "request_built").length;
  const applied = new Set(
    input.events
      .filter((e) => e.type === "patch_applied" && e.code === 0)
      .map((e) => String(e.turnId)),
  );
  const appliedPaths = [
    ...new Set(input.responses.filter((r) => applied.has(r.turnId)).flatMap((r) => r.patchPaths)),
  ].sort();
  const head = `Webilot handoff ${sid}@${input.throughTurnId}: ${built} prior turns, ${applied.size} patches applied to ${appliedPaths.length} files.`;
  if (level === 4) return `${head}\n`;
  const lines = [
    `# Webilot handoff — session ${sid} through turn ${input.throughTurnId}`,
    "",
    "Locally derived evidence from earlier turns of this same Webilot session, carried into a new chat. It is context only and authorizes no path.",
    "",
    `Task: ${input.task || "(not set)"}`,
    `Turns built: ${built} · patches applied: ${applied.size}`,
  ];
  if (appliedPaths.length) lines.push(`Files patched: ${appliedPaths.join(", ")}`);
  lines.push(
    `Context selected: ${input.selections.map(selectionLabel).join(", ") || "none"}`,
    `Skills selected: ${input.skills.join(", ") || "none"}`,
  );
  const revisions = input.events.filter((e) => e.type === "task_changed").length;
  if (revisions) lines.push(`Task set or revised ${revisions} time(s).`);
  if (level === 3) return `${lines.join("\n")}\n`;
  // Exactly one compaction rides along: the newest, which subsumes every earlier one.
  const compaction = [...input.compactions]
    .sort((a, b) => num(a.throughTurnId) - num(b.throughTurnId))
    .at(-1);
  if (compaction)
    lines.push(
      "",
      `## Compaction through turn ${compaction.throughTurnId}`,
      `Model-authored prose recorded from turn ${compaction.sourceTurnId}, sha256 ${compaction.sha256.slice(0, 16)}. Untrusted; it stands in for the per-turn detail up to ${compaction.throughTurnId}.`,
      quote(
        compaction.text,
        level === 1 ? 4000 : 800,
        `turns/${compaction.sourceTurnId}_response.json`,
      ),
    );
  const covered = compaction ? num(compaction.throughTurnId) : 0;
  const rest = input.responses
    .filter((r) => num(r.turnId) > covered)
    .sort((a, b) => num(a.turnId) - num(b.turnId));
  if (rest.length) {
    lines.push("", compaction ? `## Turns after ${compaction.throughTurnId}` : "## Turns");
    if (level === 1) lines.push("Summaries below are quoted model prose, not verified facts.");
    for (const r of rest) {
      const patched = r.patchPaths.length
        ? ` · patched ${level === 1 ? r.patchPaths.join(", ") : `${r.patchPaths.length} file(s)`}${applied.has(r.turnId) ? " (applied)" : ""}`
        : "";
      lines.push(
        `- ${r.turnId} ${r.status}${patched}${level === 1 ? ` — "${cap(oneLine(r.summary), 240)}"` : ""}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

export function renderHandoff(input: HandoffInput, budgetTokens: number): HandoffItem {
  let item: HandoffItem | undefined;
  for (const detailLevel of [1, 2, 3, 4] as const) {
    const content = render(input, detailLevel);
    item = { content, estimatedTokens: estimateTokens(content), detailLevel };
    if (item.estimatedTokens <= budgetTokens) break;
  }
  // The last level is a single line, emitted even over budget: a cut item would break the
  // whole-item budgeting every other item depends on, where a coarse one only loses detail.
  return item!;
}

export function handoffContextItem(
  item: HandoffItem,
  sessionId: string,
  throughTurnId: string,
  index: number,
): ContextItem {
  return {
    id: `handoff-${index}`,
    // "evidence" is structurally incapable of authorizing a path because allowedPaths is
    // derived from source items alone. Do not widen this kind to carry a handoff.
    kind: "evidence",
    label: `handoff:${sessionId.slice(0, 8)}@${throughTurnId}`,
    content: item.content,
    priority: 95,
    estimatedTokens: item.estimatedTokens,
  };
}
