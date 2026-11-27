import type { MatchTier } from "@webilot/domain";
import { reject } from "../rejection.js";

/**
 * One find/replace operation. `find` is model-authored text that must occur exactly once in the
 * current file under the first tier that finds anything at all. Nothing here invents content:
 * every tier only decides *where* the model's own `replace` text goes.
 */
export interface EditOp {
  find: string;
  replace: string;
  /**
   * Whole-line matching on these exact lines. Set for hunks recovered from a unified diff, whose
   * lines are always complete, so a substring match could never land mid-line by accident. Lines
   * rather than joined text, because a hunk of one blank line and a hunk of none differ.
   */
  lines?: { find: string[]; replace: string[] };
  /**
   * For a diff hunk with no old lines at all: insert after this many lines. It is the one place a
   * model-supplied coordinate is used, because there is no text to locate.
   */
  insertAfter?: number;
}
export interface EditLocation {
  /** The action this edit came from, as indexed in the response. */
  action: number;
  /** The edit's index within that action. */
  edit: number;
}
export interface AppliedEdit extends EditLocation {
  tier: MatchTier;
  /** 1-based line where the match starts in the content the edit was applied to. */
  line: number;
}

type Compare = (a: string, b: string) => boolean;
const LINE_TIERS: Array<[MatchTier, Compare]> = [
  ["exact", (a, b) => a === b],
  ["trailing_whitespace", (a, b) => a.trimEnd() === b.trimEnd()],
  ["indentation", (a, b) => a.trim() === b.trim()],
];
// `12 | text` and `12│text`: the shape of a numbered excerpt, copied into find text by mistake.
const ANNOTATION = /^ *\d+ ?[|│] ?/;

const lineOf = (text: string, offset: number): number => text.slice(0, offset).split("\n").length;
const leading = (line: string): string => /^[ \t]*/.exec(line)![0];
const dropFinalNewline = (text: string): string => (text.endsWith("\n") ? text.slice(0, -1) : text);
const splitLines = (text: string): string[] =>
  text === "" ? [] : dropFinalNewline(text).split("\n");

/** A file whose every line break is CRLF is edited in LF and converted back, so a model's LF text still matches. */
function lineEnding(text: string): { crlf: boolean; work: string } {
  const lf = text.split("\n").length - 1;
  const crlf = text.split("\r\n").length - 1;
  return lf > 0 && lf === crlf
    ? { crlf: true, work: text.replaceAll("\r\n", "\n") }
    : { crlf: false, work: text };
}

function exactOffsets(work: string, find: string): number[] {
  const found: number[] = [];
  for (let at = work.indexOf(find); at !== -1; at = work.indexOf(find, at + 1)) {
    found.push(at);
    if (found.length > 8) break;
  }
  return found;
}

/** Start indices of every window of `content` whose lines equal `find` under `same`. */
function lineWindows(content: string[], end: number, find: string[], same: Compare): number[] {
  const found: number[] = [];
  if (!find.length) return found;
  for (let start = 0; start + find.length <= end; start++) {
    let ok = true;
    for (let i = 0; ok && i < find.length; i++) ok = same(content[start + i]!, find[i]!);
    if (ok) found.push(start);
    if (found.length > 8) break;
  }
  return found;
}

/** Shifts each replacement line by the indent the match actually has, when the model's differed. */
function reindent(replace: string[], find: string[], matched: string[]): string[] {
  const k = find.findIndex((line) => line.trim() !== "");
  if (k === -1) return replace;
  const from = leading(find[k]!);
  const to = leading(matched[k]!);
  if (from === to) return replace;
  return replace.map((line) =>
    line.trim() === "" ? line : line.startsWith(from) ? to + line.slice(from.length) : line,
  );
}

/** The window most like `find`, for the refusal. A pointer, never a correction. */
function closest(
  content: string[],
  end: number,
  find: string[],
): { start: number; similarity: number } | undefined {
  if (!find.length || find.length > end) return undefined;
  const wanted = find.map((line) => line.trim());
  let best: { start: number; similarity: number } | undefined;
  for (let start = 0; start + find.length <= end; start++) {
    let same = 0;
    for (let i = 0; i < find.length; i++) if (content[start + i]!.trim() === wanted[i]) same++;
    const similarity = same / find.length;
    if (!best || similarity > best.similarity) best = { start, similarity };
  }
  return best && best.similarity > 0 ? best : undefined;
}

function located(path: string, at: EditLocation): string {
  return `${path} (action ${at.action}, edit ${at.edit})`;
}

/**
 * Applies `op` to `work` (LF text). Tiers run from strictest to loosest, and the first tier that
 * finds any match decides: one match is applied, several are refused as ambiguous. A looser tier
 * never overrules a stricter one that found more than one candidate.
 */
function applyOne(
  work: string,
  op: EditOp,
  path: string,
  at: EditLocation,
): { work: string; tier: MatchTier; line: number } {
  const find = op.find.replaceAll("\r\n", "\n");
  const replace = op.replace.replaceAll("\r\n", "\n");
  const content = work.split("\n");
  // A trailing newline leaves one empty element after the last line. It is not a line a find
  // can match, or replacing it would erase the file's final newline.
  const end = work.endsWith("\n") ? content.length - 1 : content.length;

  const sourceFind = op.lines ? op.lines.find : splitLines(find);
  const sourceReplace = op.lines ? op.lines.replace : splitLines(replace);
  if (op.lines ? !sourceFind.length : find === "") {
    if (op.insertAfter === undefined)
      throw reject("policy", "edit.invalid", `Empty find text in ${located(path, at)}`, {
        detail: { path, action: at.action, edit: at.edit },
        suggestions: [
          "Every edit's find is text copied from the current file. Use a write action to create a file or replace one whole.",
        ],
      });
    const after = Math.min(Math.max(op.insertAfter, 0), end);
    content.splice(after, 0, ...sourceReplace);
    return { work: content.join("\n"), tier: "diff_anchor", line: after + 1 };
  }

  if (!op.lines) {
    const offsets = exactOffsets(work, find);
    if (offsets.length === 1)
      return {
        work: work.slice(0, offsets[0]) + replace + work.slice(offsets[0]! + find.length),
        tier: "exact",
        line: lineOf(work, offsets[0]!),
      };
    if (offsets.length > 1)
      throw ambiguous(
        path,
        at,
        "exact",
        offsets.map((o) => lineOf(work, o)),
      );
  }

  const attempts: Array<{ tier?: MatchTier; find: string[]; replace: string[] }> = [
    { find: sourceFind, replace: sourceReplace },
  ];
  const findLines = attempts[0]!.find;
  if (findLines.length && findLines.every((line) => line === "" || ANNOTATION.test(line)))
    attempts.push({
      tier: "line_annotations",
      find: findLines.map((line) => line.replace(ANNOTATION, "")),
      replace: attempts[0]!.replace.map((line) => line.replace(ANNOTATION, "")),
    });

  for (const attempt of attempts)
    for (const [tier, same] of LINE_TIERS) {
      // Whole-line exact is what the substring pass already tried, unless lines were stripped.
      if (tier === "exact" && !op.lines && !attempt.tier) continue;
      const starts = lineWindows(content, end, attempt.find, same);
      if (starts.length > 1)
        throw ambiguous(
          path,
          at,
          attempt.tier ?? tier,
          starts.map((s) => s + 1),
        );
      if (starts.length === 1) {
        const start = starts[0]!;
        const matched = content.slice(start, start + attempt.find.length);
        const lines =
          tier === "indentation"
            ? reindent(attempt.replace, attempt.find, matched)
            : attempt.replace;
        content.splice(start, attempt.find.length, ...lines);
        return { work: content.join("\n"), tier: attempt.tier ?? tier, line: start + 1 };
      }
    }

  const near = closest(content, end, findLines);
  throw reject("policy", "edit.not_found", `Find text does not occur in ${located(path, at)}`, {
    detail: {
      path,
      action: at.action,
      edit: at.edit,
      ...(near
        ? {
            closestStartLine: near.start + 1,
            closestEndLine: near.start + findLines.length,
            closestSimilarity: Math.round(near.similarity * 100),
          }
        : {}),
    },
    suggestions: [
      "Copy find text verbatim from the current file; it must occur exactly once. Keep it short: a few distinctive lines are enough.",
      ...(near
        ? [
            `The closest region is ${path} lines ${near.start + 1}-${near.start + findLines.length} (${Math.round(near.similarity * 100)}% of lines match). If your copy of the file may be stale, return needs_context with a request_context file ask for that range.`,
          ]
        : [
            `Nothing in ${path} resembles the find text. Return needs_context with a request_context file ask for ${path} if you have not seen its current content.`,
          ]),
    ],
  });
}

function ambiguous(path: string, at: EditLocation, tier: MatchTier, lines: number[]) {
  const shown = lines.slice(0, 8).map(String);
  return reject(
    "policy",
    "edit.ambiguous",
    `Find text occurs more than once in ${located(path, at)}`,
    {
      detail: { path, action: at.action, edit: at.edit, tier, lines: shown },
      suggestions: [
        `The find text matches at lines ${shown.join(", ")}. Extend it with neighbouring lines until it occurs exactly once.`,
      ],
    },
  );
}

/**
 * Applies a sequence of edits to one file's content, each against the result of the previous.
 * Line endings are preserved: a CRLF file stays CRLF whatever the model sent.
 */
export function applyEdits(
  content: string,
  ops: Array<EditOp & EditLocation>,
  path: string,
): { content: string; applied: AppliedEdit[] } {
  const { crlf, work: start } = lineEnding(content);
  let work = start;
  const applied: AppliedEdit[] = [];
  for (const op of ops) {
    const at = { action: op.action, edit: op.edit };
    const result = applyOne(work, op, path, at);
    work = result.work;
    applied.push({ ...at, tier: result.tier, line: result.line });
  }
  return { content: crlf ? work.replaceAll("\n", "\r\n") : work, applied };
}
