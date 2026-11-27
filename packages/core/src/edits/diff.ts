/**
 * The harness writes every diff it validates. Lines carry their own terminator, so a last line
 * without a final newline never compares equal to the same text with one, and `\ No newline at
 * end of file` falls out of rendering instead of being special-cased.
 */
const CONTEXT = 3;
// Above this many cells the middle of a change is rendered as one replacement rather than
// aligned. Still a correct diff, only a less minimal one, and it bounds memory.
const ALIGN_LIMIT = 4_000_000;

type Op = { kind: "=" | "-" | "+"; a: number; b: number };

function splitKeep(text: string): string[] {
  if (text === "") return [];
  const parts = text.split("\n").map((line) => `${line}\n`);
  if (text.endsWith("\n")) parts.pop();
  else parts[parts.length - 1] = parts[parts.length - 1]!.slice(0, -1);
  return parts;
}

function align(a: string[], b: string[]): Op[] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail++;
  const ops: Op[] = [];
  for (let i = 0; i < head; i++) ops.push({ kind: "=", a: i, b: i });
  const n = a.length - head - tail;
  const m = b.length - head - tail;
  if (n * m > ALIGN_LIMIT || n === 0 || m === 0) {
    for (let i = 0; i < n; i++) ops.push({ kind: "-", a: head + i, b: head });
    for (let j = 0; j < m; j++) ops.push({ kind: "+", a: head + n, b: head + j });
  } else {
    // Longest common subsequence over the changed middle only.
    const w = m + 1;
    const table = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        table[i * w + j] =
          a[head + i] === b[head + j]
            ? table[(i + 1) * w + j + 1]! + 1
            : Math.max(table[(i + 1) * w + j]!, table[i * w + j + 1]!);
    let i = 0,
      j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[head + i] === b[head + j]) {
        ops.push({ kind: "=", a: head + i++, b: head + j++ });
      } else if (i < n && (j === m || table[(i + 1) * w + j]! >= table[i * w + j + 1]!)) {
        // Removals before additions on a tie, the order every diff reader expects.
        ops.push({ kind: "-", a: head + i++, b: head + j });
      } else {
        ops.push({ kind: "+", a: head + i, b: head + j++ });
      }
    }
  }
  for (let k = 0; k < tail; k++)
    ops.push({ kind: "=", a: a.length - tail + k, b: b.length - tail + k });
  return ops;
}

const range = (start: number, count: number): string =>
  count === 1 ? `${start}` : `${start},${count}`;

function emit(prefix: string, line: string, out: string[]): void {
  if (line.endsWith("\n")) out.push(prefix + line.slice(0, -1));
  else out.push(prefix + line, "\\ No newline at end of file");
}

export interface RenderedDiff {
  text: string;
  additions: number;
  deletions: number;
}

/**
 * One file's section of a git-style unified diff. `before` null creates the file, `after` null
 * deletes it. Returns an empty text when the content is unchanged.
 */
export function renderFileDiff(
  path: string,
  before: string | null,
  after: string | null,
  mode = "100644",
): RenderedDiff {
  const a = splitKeep(before ?? "");
  const b = splitKeep(after ?? "");
  if (before !== null && after !== null && before === after)
    return { text: "", additions: 0, deletions: 0 };
  const ops = align(a, b);
  const out: string[] = [`diff --git a/${path} b/${path}`];
  if (before === null) out.push(`new file mode ${mode}`);
  if (after === null) out.push(`deleted file mode ${mode}`);
  out.push(before === null ? "--- /dev/null" : `--- a/${path}`);
  out.push(after === null ? "+++ /dev/null" : `+++ b/${path}`);
  let additions = 0,
    deletions = 0;
  const changed = ops.flatMap((op, index) => (op.kind === "=" ? [] : [index]));
  let k = 0;
  while (k < changed.length) {
    // Grow a hunk while the next change is within two context windows of the last.
    let last = k;
    while (last + 1 < changed.length && changed[last + 1]! - changed[last]! <= CONTEXT * 2 + 1)
      last++;
    const from = Math.max(0, changed[k]! - CONTEXT);
    const to = Math.min(ops.length - 1, changed[last]! + CONTEXT);
    const slice = ops.slice(from, to + 1);
    const first = slice[0]!;
    const oldCount = slice.filter((op) => op.kind !== "+").length;
    const newCount = slice.filter((op) => op.kind !== "-").length;
    const oldStart = oldCount === 0 ? first.a : first.a + 1;
    const newStart = newCount === 0 ? first.b : first.b + 1;
    out.push(`@@ -${range(oldStart, oldCount)} +${range(newStart, newCount)} @@`);
    for (const op of slice) {
      if (op.kind === "=") emit(" ", a[op.a]!, out);
      else if (op.kind === "-") {
        emit("-", a[op.a]!, out);
        deletions++;
      } else {
        emit("+", b[op.b]!, out);
        additions++;
      }
    }
    k = last + 1;
  }
  return { text: `${out.join("\n")}\n`, additions, deletions };
}
