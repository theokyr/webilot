/**
 * A unified diff drawn as DOM.
 *
 * This parses for DISPLAY ONLY. Nothing here decides anything about a patch: path authorization,
 * file counts, and the fingerprint gate all live in packages/core/src/patch-policy.ts, and the
 * PatchReview the server reports is the only counting an operator should act on. The numbers this
 * module puts on a file header exist so a human can read the diff, not so anything can trust them.
 */
import { el } from "../dom.js";
import { ui } from "../state.js";

interface Row {
  kind: "ctx" | "add" | "del";
  old: number | null;
  next: number | null;
  text: string;
}
type Line = Row | { kind: "hunk"; text: string } | { kind: "meta"; text: string };

interface FileDiff {
  path: string;
  /** The `---` side, kept so a deletion whose `+++` is /dev/null still shows a name. */
  from: string;
  header: boolean;
  lines: Line[];
  adds: number;
  dels: number;
}

export interface DiffStats {
  files: number;
  additions: number;
  deletions: number;
  bytes: number;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const MARK = { ctx: " ", add: "+", del: "-" } as const;
const CLASS = { ctx: "diff-ctx", add: "diff-add", del: "diff-del" } as const;
const seeded = new Set<string>();

// `a/` and `b/` are git's own prefixes and a trailing tab carries a timestamp. Display only.
const clean = (value: string): string => value.split("\t")[0]!.replace(/^[ab]\//, "");

function parseDiff(source: string): FileDiff[] {
  const files: FileDiff[] = [];
  let file: FileDiff | undefined;
  const open = (path: string): FileDiff => {
    file = { path, from: "", header: false, lines: [], adds: 0, dels: 0 };
    files.push(file);
    return file;
  };
  const at = (): FileDiff => file ?? open("");
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("diff --git")) {
      open(/ b\/(.+)$/.exec(line)?.[1] ?? "").lines.push({ kind: "meta", text: line });
      continue;
    }
    if (line.startsWith("--- ")) {
      const target = file && !file.header ? file : open("");
      target.header = true;
      target.from = clean(line.slice(4));
      if (!target.path) target.path = target.from;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const target = at();
      const to = clean(line.slice(4));
      target.path = to === "/dev/null" ? target.from : to;
      continue;
    }
    const hunk = HUNK.exec(line);
    if (!hunk) {
      // "" is the tail of the final newline, never a context line: git spells an empty context " ".
      // Everything else out here is `index …`, `new file mode …`, or `Binary files … differ`.
      if (!file || line === "") continue;
      file.lines.push({ kind: "meta", text: line });
      continue;
    }
    // Consume exactly the line counts the header declares, exactly as patch-policy.ts does, so a
    // deleted line whose own text begins "-- " is body and never mistaken for a `---` file header.
    let old = Number(hunk[1]);
    let next = Number(hunk[3]);
    let oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
    let newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
    const target = at();
    target.lines.push({ kind: "hunk", text: line });
    while (oldLeft > 0 || newLeft > 0) {
      const body = lines[++i];
      // A truncated or miscounted hunk is shown as far as it goes: the engine already accepted
      // this patch or already refused it, and a renderer that hid the remainder would be lying.
      if (body === undefined) break;
      if (body.startsWith("\\")) {
        target.lines.push({ kind: "meta", text: body });
        continue;
      }
      const mark = body[0];
      if (mark === "+") {
        target.lines.push({ kind: "add", old: null, next: next++, text: body.slice(1) });
        target.adds++;
        newLeft--;
      } else if (mark === "-") {
        target.lines.push({ kind: "del", old: old++, next: null, text: body.slice(1) });
        target.dels++;
        oldLeft--;
      } else if (body === "" || mark === " ") {
        target.lines.push({ kind: "ctx", old: old++, next: next++, text: body.slice(1) });
        oldLeft--;
        newLeft--;
      } else {
        // The counts overstated the body. Hand the line back to the outer scan rather than
        // swallowing a header that really is one.
        i--;
        break;
      }
    }
  }
  return files;
}

function lineNode(line: Line): HTMLElement {
  if (line.kind === "hunk")
    return el(
      "div",
      { class: "diff-hunk" },
      el("span", { class: "diff-old" }, "@@"),
      el("span", { class: "diff-text" }, line.text),
    );
  if (line.kind === "meta") return el("div", { class: "diff-meta" }, line.text);
  return el(
    "div",
    { class: `diff-line ${CLASS[line.kind]}` },
    el("span", { class: "diff-old" }, line.old === null ? "" : String(line.old)),
    el("span", { class: "diff-new" }, line.next === null ? "" : String(line.next)),
    el("span", { class: "diff-mark" }, MARK[line.kind]),
    el("span", { class: "diff-text" }, line.text),
  );
}

/** Collapse lives in `ui.expandedFiles` so a repaint restores it, and toggles in place so it costs none. */
function fileNode(file: FileDiff, key: string): HTMLElement {
  const id = `${key}:${file.path}`;
  const shown = ui.expandedFiles.has(id);
  const glyph = el("span", { class: "glyph" }, shown ? "▾" : "▸");
  const head = el(
    "button",
    { class: "diff-file-head", type: "button", aria: { expanded: String(shown) } },
    glyph,
    el("span", { class: "diff-path" }, file.path || "(unnamed file section)"),
    el(
      "span",
      { class: "diff-stat" },
      el("span", { class: "diff-stat-add" }, `+${file.adds}`),
      el("span", { class: "diff-stat-del" }, `−${file.dels}`),
    ),
  );
  const node = el(
    "div",
    { class: `diff-file${shown ? "" : " is-collapsed"}` },
    head,
    el("div", { class: "diff-body" }, file.lines.map(lineNode)),
  );
  head.addEventListener("click", () => {
    const open = !ui.expandedFiles.has(id);
    if (open) ui.expandedFiles.add(id);
    else ui.expandedFiles.delete(id);
    node.classList.toggle("is-collapsed", !open);
    head.setAttribute("aria-expanded", String(open));
    glyph.textContent = open ? "▾" : "▸";
  });
  return node;
}

/** Counted in this browser, for display. `PatchReview` is the authority wherever one exists. */
export function diffStats(unifiedDiff: string): DiffStats {
  const files = parseDiff(unifiedDiff);
  return {
    files: files.length,
    additions: files.reduce((n, file) => n + file.adds, 0),
    deletions: files.reduce((n, file) => n + file.dels, 0),
    bytes: new TextEncoder().encode(unifiedDiff).length,
  };
}

export function renderDiff(unifiedDiff: string, key: string): HTMLElement {
  const files = parseDiff(unifiedDiff);
  // Nothing recognisable: show the bytes rather than an empty box, because a diff this renderer
  // cannot structure but the engine nevertheless accepted is exactly what an operator must read.
  if (!files.length)
    return el("div", { class: "diff" }, el("div", { class: "diff-meta pre" }, unifiedDiff));
  if (!seeded.has(key)) {
    seeded.add(key);
    if (files.length <= 3) for (const file of files) ui.expandedFiles.add(`${key}:${file.path}`);
  }
  return el(
    "div",
    { class: "diff" },
    files.map((file) => fileNode(file, key)),
  );
}
