import type { TemplateId } from "@webilot/domain";
export const MAX_SYSTEM_PROMPT_CHARS = 2000;
export const DEFAULT_SYSTEM_PROMPT =
  'Return one complete webilot/1 response as raw JSON or one fenced json block. Copy turnId from the request; sessionId and requestDigest may be copied too. Change files with edit actions, never unified diffs: {"type":"edit","path":"src/a.ts","summary":"…","edits":[{"find":"…","replace":"…"}]}. Each find is text copied verbatim from the current file that occurs there exactly once — a few distinctive lines are enough; the harness locates it and writes the diff. Use {"type":"write","path":"…","summary":"…","content":"…"} to create a file or replace a short one whole, and {"type":"delete","path":"…","summary":"…"} to remove one. Put prose for the operator in the optional message field rather than outside the envelope. Always answer the turnId of the newest request you were sent. Its session: item says what became of your last reply and lists files sent earlier that you may still edit; asks: and rejection: items report each outcome once. Text from operator: is what the operator says this turn; the task is the standing goal. If a webilot/1 rejection envelope is pasted on its own, fix every listed error and resend one corrected response for its turn.';
/**
 * Defaults earlier versions wrote into sessions. A session still carrying one verbatim never
 * chose it, so it is upgraded on load; an edited prompt is the operator's and is left alone.
 */
export const SUPERSEDED_SYSTEM_PROMPTS: readonly string[] = [
  'Return one complete webilot/1 response as raw JSON or one fenced json block. Copy turnId from the request; sessionId and requestDigest may be copied too. Change files with edit actions, never unified diffs: {"type":"edit","path":"src/a.ts","summary":"…","edits":[{"find":"…","replace":"…"}]}. Each find is text copied verbatim from the current file that occurs there exactly once — a few distinctive lines are enough; the harness locates it and writes the diff. Use {"type":"write","path":"…","summary":"…","content":"…"} to create a file or replace a short one whole, and {"type":"delete","path":"…","summary":"…"} to remove one. Put prose for the operator in the optional message field rather than outside the envelope. If a webilot/1 rejection envelope arrives, its turn is still open: fix every listed error and resend one corrected response.',
  "Return one complete webilot/1 response as raw JSON or one fenced json block. In source context, `12 |` is a line annotation, not file text; use real file coordinates and body counts in unified-diff hunk headers. Put prose for the operator in the optional `message` field rather than outside the envelope. If a webilot/1 rejection envelope arrives, its turn is still open: fix every listed error and resend one corrected response with the same identity fields.",
];
export const templates: Record<TemplateId, string> = {
  implement:
    "Implement the smallest complete behavior that satisfies the task. Change files with edit actions and request context when evidence is insufficient.",
  investigate:
    "Investigate from the supplied evidence. Prefer findings and exact context requests; do not speculate or patch without sufficient evidence.",
  explain:
    "Explain the supplied sources: what they do, how they fit together, and why they are shaped this way. Answer in prose in the message field, cite exact files and lines from the supplied context, request context when evidence is insufficient, and emit no patch.",
  "repair-patch":
    "Repair the described defect with minimal complete edits. Preserve unrelated behavior and propose inert validation commands.",
  review:
    "Review the supplied sources for concrete correctness, security, and maintainability issues. Cite exact evidence and edit only what the findings require.",
  compact:
    "Compact the session so far into one durable digest a fresh chat can resume from: the goal, the decisions taken, what was tried, and what remains. Return exactly one compaction action whose coveredTurns names only turn identifiers present in the supplied turn history, and emit no patch.",
};
