import type { TemplateId } from "@webilot/domain";
export const MAX_SYSTEM_PROMPT_CHARS = 2000;
export const DEFAULT_SYSTEM_PROMPT =
  "Return one complete webilot/1 response as raw JSON or one fenced json block. In source context, `12 |` is a line annotation, not file text; use real file coordinates and body counts in unified-diff hunk headers. Put prose for the operator in the optional `message` field rather than outside the envelope. If a webilot/1 rejection envelope arrives, its turn is still open: fix every listed error and resend one corrected response with the same identity fields.";
export const templates: Record<TemplateId, string> = {
  implement:
    "Implement the smallest complete behavior that satisfies the task. Return complete patches only and request context when evidence is insufficient.",
  investigate:
    "Investigate from the supplied evidence. Prefer findings and exact context requests; do not speculate or patch without sufficient evidence.",
  explain:
    "Explain the supplied sources: what they do, how they fit together, and why they are shaped this way. Answer in prose in the message field, cite exact files and lines from the supplied context, request context when evidence is insufficient, and emit no patch.",
  "repair-patch":
    "Repair the described defect with a minimal complete patch. Preserve unrelated behavior and propose inert validation commands.",
  review:
    "Review the supplied sources for concrete correctness, security, and maintainability issues. Cite exact evidence and patch only authorized paths.",
  compact:
    "Compact the session so far into one durable digest a fresh chat can resume from: the goal, the decisions taken, what was tried, and what remains. Return exactly one compaction action whose coveredTurns names only turn identifiers present in the supplied turn history, and emit no patch.",
};
