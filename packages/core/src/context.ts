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
export function parseSelection(spec: string): SourceSelection {
  const range = /^(.+):(\d+)(-(\d*)?)?$/.exec(spec);
  if (!range) return { path: normalizeRepositoryPath(spec) };
  const path = normalizeRepositoryPath(range[1]!);
  const rawStart = range[2];
  const hasHyphen = range[3] !== undefined;
  const rawEnd = range[4];
  const start = Number(rawStart);
  if (start < 1) throw new Error("Line numbers start at 1");
  if (!hasHyphen) return { path, start, end: start };
  if (rawEnd === "" || rawEnd === undefined) return { path, start, end: null };
  const end = Number(rawEnd);
  if (end < start) throw new Error("Range end precedes start");
  return { path, start, end };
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
  const finalNewline = text.endsWith("\n");
  const lines = text.split("\n");
  if (finalNewline) lines.pop();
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
