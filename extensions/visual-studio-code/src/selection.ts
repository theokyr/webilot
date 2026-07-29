export interface SelectionLike {
  readonly isEmpty: boolean;
  readonly start: { readonly line: number };
  readonly end: { readonly line: number; readonly character: number };
}

export function selectionRange(selection: SelectionLike): { start: number; end: number } {
  const start = selection.start.line + 1;
  const end =
    !selection.isEmpty && selection.end.character === 0 && selection.end.line > selection.start.line
      ? selection.end.line
      : selection.end.line + 1;
  return { start, end: Math.max(start, end) };
}
