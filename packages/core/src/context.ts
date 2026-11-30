import { isAbsolute } from "node:path";
import { encode } from "gpt-tokenizer";
import type { SourceSelection } from "@webilot/domain";

export const estimateTokens = (text: string): number => encode(text).length;
export function normalizeRepositoryPath(input: string): string {
  const path = input.replaceAll("\\", "/");
  if (
    !path ||
    isAbsolute(input) ||
    /^[A-Za-z]:/.test(path) ||
    path.startsWith("/") ||
    path.includes("\0")
  )
    throw new Error(`Unsafe repository path: ${input}`);
  const parts = path.split("/");
  if (parts.some((p) => !p || p === "." || p === ".."))
    throw new Error(`Ambiguous repository path: ${input}`);
  return parts.join("/");
}

/**
 * Search scopes are converted to an explicit Git `glob` pathspec by the repository adapter.
 * Keep the accepted grammar deliberately smaller than Git's pathspec language so a model cannot
 * smuggle in exclusion or other magic that broadens the scope shown to the operator.
 */
export function normalizeSearchScope(input: string): string {
  const scope = input.replaceAll("\\", "/");
  const unsupported = [...scope].some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127 || "[]{}".includes(character);
  });
  if (
    !scope ||
    isAbsolute(input) ||
    /^[A-Za-z]:/.test(scope) ||
    scope.startsWith("/") ||
    scope.includes("\0") ||
    scope.includes(":") ||
    unsupported
  )
    throw new Error(`Unsafe search scope: ${input}`);
  const parts = scope.split("/");
  if (
    parts.some(
      (part) => !part || part === "." || part === ".." || (part.includes("**") && part !== "**"),
    )
  )
    throw new Error(`Ambiguous search scope: ${input}`);
  return parts.join("/");
}

/**
 * Normalizes and validates a structured source coordinate before it becomes durable state.
 * Adapters may accept richer input forms, but the engine stores only this canonical shape.
 */
export function normalizeSelection(selection: SourceSelection): SourceSelection {
  return normalizeRange(normalizeRepositoryPath(selection.path), selection);
}

/**
 * A reference coordinate outside the repository: an absolute path the operator named, with the
 * same range grammar as a selection. It is never a repository path and never authorizes one.
 */
export function normalizeReference(selection: SourceSelection): SourceSelection {
  const path = selection.path;
  if (!path || path.includes("\0") || !(isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path)))
    throw new Error(`A reference must be an absolute path: ${path}`);
  return normalizeRange(path, selection);
}

function normalizeRange(path: string, selection: SourceSelection): SourceSelection {
  if (selection.start === undefined) {
    if (selection.end !== undefined) throw new Error("A range end requires a range start");
    return { path };
  }
  if (!Number.isSafeInteger(selection.start) || selection.start < 1)
    throw new Error("Line numbers start at 1");
  const end = selection.end === undefined ? selection.start : selection.end;
  if (end !== null && (!Number.isSafeInteger(end) || end < selection.start))
    throw new Error("Range end precedes start");
  return { path, start: selection.start, end };
}

export function parseSelection(spec: string): SourceSelection {
  const range = /^(.+):(\d+)(-(\d*)?)?$/.exec(spec);
  if (!range) return normalizeSelection({ path: spec });
  const path = range[1]!;
  const rawStart = range[2];
  const hasHyphen = range[3] !== undefined;
  const rawEnd = range[4];
  const start = Number(rawStart);
  if (!hasHyphen) return normalizeSelection({ path, start, end: start });
  if (rawEnd === "" || rawEnd === undefined) return normalizeSelection({ path, start, end: null });
  const end = Number(rawEnd);
  return normalizeSelection({ path, start, end });
}
export function selectionLabel(s: SourceSelection): string {
  if (s.start === undefined) return s.path;
  return s.end === null
    ? `${s.path}:${s.start}-`
    : s.end === s.start
      ? `${s.path}:${s.start}`
      : `${s.path}:${s.start}-${s.end}`;
}
export function sourceContent(selection: SourceSelection, text: string): string {
  return sliceSource(normalizeSelection(selection), text);
}

/** The same exact slice as `sourceContent`, for a reference outside the repository. */
export function referenceContent(selection: SourceSelection, text: string): string {
  return sliceSource(normalizeReference(selection), text);
}

function sourceLines(text: string): string[] {
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  return lines;
}

/** How many lines `sourceContent` sees in `text`: the line numbers a range may name. */
export function sourceLineCount(text: string): number {
  return sourceLines(text).length;
}

/**
 * A range fitted to a file of `lines` lines. A range running past EOF keeps the part that exists;
 * one that starts past EOF slides back, keeping its width, to end at the last line. The caller
 * is told the fitted range was not the one asked for, so it can say so; nothing is invented —
 * the result names only lines the file has. A whole-file or in-range selection is unchanged.
 */
export function fitSelection(selection: SourceSelection, lines: number): SourceSelection {
  if (selection.start === undefined) return selection;
  const last = Math.max(lines, 1);
  const end = selection.end === undefined ? selection.start : selection.end;
  if (selection.start <= last && (end === null || end <= last)) return selection;
  if (selection.start <= last) return { path: selection.path, start: selection.start, end: last };
  const width = end === null ? 1 : end - selection.start + 1;
  return { path: selection.path, start: Math.max(1, last - width + 1), end: last };
}

function sliceSource(selection: SourceSelection, text: string): string {
  const finalNewline = text.endsWith("\n");
  const lines = sourceLines(text);
  const start = selection.start ?? 1;
  const end =
    selection.start === undefined || selection.end === null ? lines.length : selection.end;
  if (start > lines.length)
    throw new Error(`Selection starts beyond EOF: ${selectionLabel(selection)}`);
  if (end === undefined || end > lines.length)
    throw new Error(`Selection ends beyond EOF: ${selectionLabel(selection)}`);
  const reachesEof = end === lines.length;
  let content = lines.slice(start - 1, end).join("\n");
  if (reachesEof)
    content += `${content ? "\n" : ""}[[webilot:eof final-newline-${finalNewline ? "present" : "absent"}]]`;
  return content;
}
