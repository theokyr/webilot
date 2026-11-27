import { normalizeRepositoryPath } from "../context.js";
import { reject } from "../rejection.js";
import type { EditOp } from "./match.js";

/**
 * A unified diff read for what it says, not for where it claims to say it.
 *
 * Models write hunk bodies well and hunk headers badly: counts drift, offsets go stale, and a
 * blank context line loses its leading space. So a hunk is read as a find/replace pair — its
 * context and removed lines are the text to find, its context and added lines the replacement —
 * and located in the current file by the same matcher an edit action uses. Header counts are
 * ignored and offsets are consulted only for a hunk that has no old lines to find. Every byte of
 * content still comes from the model; the harness recomputes only position and counts.
 */
export interface DiffSection {
  path: string;
  create: boolean;
  remove: boolean;
  hunks: Array<EditOp & { lines: NonNullable<EditOp["lines"]> }>;
}
export interface ParsedDiff {
  sections: DiffSection[];
  /** Lexical leniencies used while reading, enumerated for the receipt. */
  repairs: string[];
}

const UNSUPPORTED =
  /^(?:GIT binary patch|Binary files |similarity index |rename (?:from|to) |copy (?:from|to) |old mode |new mode )/;

function headerPath(raw: string): string | null {
  const value = raw.split("\t", 1)[0]!.trim();
  if (value === "/dev/null") return null;
  const bare = /^[ab]\//.test(value) ? value.slice(2) : value;
  try {
    return normalizeRepositoryPath(bare);
  } catch (e) {
    throw reject("policy", "patch.malformed_diff", (e as Error).message, {
      detail: { header: value.slice(0, 200) },
      suggestions: ["Name repository-relative paths: `--- a/<path>` then `+++ b/<path>`."],
    });
  }
}

export function parseLenientDiff(diff: string): ParsedDiff {
  const lines = diff.replaceAll("\r\n", "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const sections: DiffSection[] = [];
  const repairs = new Set<string>();
  let section: DiffSection | undefined;
  let hunk: DiffSection["hunks"][number] | undefined;
  let gitPath: string | null | undefined;

  const open = (path: string | null | undefined): DiffSection => {
    if (!path)
      throw reject("policy", "patch.malformed_diff", "Diff section names no file path", {
        suggestions: ["Start every file with `--- a/<path>` and `+++ b/<path>` before its hunks."],
      });
    const created: DiffSection = { path, create: false, remove: false, hunks: [] };
    sections.push(created);
    return created;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git (?:a\/)?(\S+) (?:b\/)?(\S+)$/.exec(line);
      gitPath = m ? headerPath(m[2]!) : undefined;
      section = undefined;
      hunk = undefined;
      continue;
    }
    // `--- ` opens a file header only when `+++ ` follows; otherwise it is a removed line that
    // happens to begin with two dashes, which a count-free reader must not mistake for a header.
    if (line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
      const old = headerPath(line.slice(4));
      const fresh = headerPath(lines[++i]!.slice(4));
      if (old && fresh && old !== fresh)
        throw reject("policy", "patch.unsupported_change", "Rename-like patch is unsupported", {
          detail: { from: old, to: fresh },
          suggestions: [
            "Both headers must name the same path. To move a file, write the new path and delete the old one.",
          ],
        });
      section = open(fresh ?? old ?? gitPath);
      section.create = old === null;
      section.remove = fresh === null;
      hunk = undefined;
      continue;
    }
    if (UNSUPPORTED.test(line))
      throw reject(
        "policy",
        "patch.unsupported_change",
        "Binary, rename, copy, and mode changes are unsupported",
        {
          detail: { matched: line.trim().slice(0, 120) },
          suggestions: [
            "Express content changes as edit or write actions; describe a rename or mode change in a note and let the operator perform it.",
          ],
        },
      );
    if (!hunk && /^(?:index |new file mode |deleted file mode )/.test(line)) continue;
    if (line.startsWith("@@")) {
      section ??= open(gitPath);
      const m = /^@@\s*-(\d+)(?:,(\d+))?/.exec(line);
      const oldStart = m ? Number(m[1]) : undefined;
      const oldCount = m ? (m[2] === undefined ? 1 : Number(m[2])) : undefined;
      hunk = {
        find: "",
        replace: "",
        lines: { find: [], replace: [] },
        // A pure insertion has no old line to find; `-N,0` means after line N.
        ...(oldStart !== undefined
          ? { insertAfter: oldCount === 0 ? oldStart : Math.max(oldStart - 1, 0) }
          : {}),
      };
      section.hunks.push(hunk);
      continue;
    }
    if (!hunk) {
      if (line.trim() === "") continue;
      throw reject(
        "policy",
        "patch.malformed_diff",
        `Unexpected line outside a hunk: ${line.slice(0, 60)}`,
        {
          detail: { line: line.slice(0, 120) },
          suggestions: ["Diff content belongs inside `@@` hunks under a `---`/`+++` file header."],
        },
      );
    }
    if (line.startsWith("\\")) continue;
    const mark = line[0];
    const body = line.slice(1);
    if (mark === "+") hunk.lines.replace.push(body);
    else if (mark === "-") hunk.lines.find.push(body);
    else if (mark === " ") {
      hunk.lines.find.push(body);
      hunk.lines.replace.push(body);
    } else {
      // A context line that lost its leading space. Reading it as context is safe: if the guess
      // is wrong, the text will not be found in the file and the hunk is refused.
      repairs.add(line === "" ? "blank_context_unprefixed" : "context_unprefixed");
      hunk.lines.find.push(line);
      hunk.lines.replace.push(line);
    }
  }
  if (!sections.length)
    throw reject("policy", "patch.empty", "Patch contains no file section", {
      suggestions: [
        "Prefer edit actions. A patch action carries at least one `---`/`+++` file header and one `@@` hunk.",
      ],
    });
  return { sections, repairs: [...repairs] };
}
