import { normalizeRepositoryPath } from "./context.js";
import { reject } from "./rejection.js";
export interface PatchFacts {
  paths: string[];
  bytes: number;
  additions: number;
  deletions: number;
}
const unsupported =
  /^(?:GIT binary patch|Binary files |similarity index |rename (?:from|to) |copy (?:from|to) |old mode |new mode |new file mode |deleted file mode )/m;
function diffPath(raw: string): string {
  const value = raw.split("\t", 1)[0]!;
  if (value === "/dev/null") return value;
  if (!(value.startsWith("a/") || value.startsWith("b/")))
    throw reject("policy", "patch.malformed_diff", `Diff path lacks a/ or b/ prefix: ${value}`, {
      detail: { header: value },
      suggestions: [
        "A file header names the same path twice, prefixed: `--- a/<path>` then `+++ b/<path>`.",
      ],
    });
  return normalizeRepositoryPath(value.slice(2));
}
export function inspectPatch(patch: string, allowedPaths: string[], maxFiles: number): PatchFacts {
  const bytes = Buffer.byteLength(patch, "utf8");
  if (bytes > 131072)
    throw reject("policy", "patch.size_exceeded", "Combined patch exceeds 131,072 byte limit", {
      detail: { bytes, limit: 131072 },
      suggestions: [
        "Return status partial with a continuation and emit the remaining files on the next turn.",
      ],
    });
  if (!patch.endsWith("\n"))
    throw reject("policy", "patch.incomplete", "Patch is incomplete: missing final newline", {
      suggestions: ["End every unifiedDiff string with a \\n escape, including the last one."],
    });
  if (unsupported.test(patch))
    throw reject(
      "policy",
      "patch.unsupported_change",
      "Binary, rename, copy, and mode changes are unsupported",
      {
        detail: { matched: unsupported.exec(patch)?.[0]?.trim() ?? "" },
        suggestions: [
          "Protocol 1 carries content edits to existing tracked files only. Express the change as ordinary hunks, or explain the rename in a note action and let the operator perform it.",
        ],
      },
    );
  const lines = patch.split("\n");
  lines.pop();
  const paths = new Set<string>();
  let additions = 0,
    deletions = 0,
    sections = 0,
    hunks = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("diff --git ")) {
      sections++;
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      if (!m)
        throw reject("policy", "patch.malformed_diff", "Malformed diff --git header", {
          detail: { line: line.slice(0, 120) },
          suggestions: ["The section header is exactly `diff --git a/<path> b/<path>`."],
        });
      const a = normalizeRepositoryPath(m[1]!);
      const b = normalizeRepositoryPath(m[2]!);
      if (a !== b)
        throw reject("policy", "patch.unsupported_change", "Rename-like patch is unsupported", {
          detail: { from: a, to: b },
          suggestions: [
            "Both sides of a section header must name the same path. Protocol 1 carries no renames.",
          ],
        });
      paths.add(a);
    } else if (line.startsWith("--- ")) {
      const old = diffPath(line.slice(4));
      const next = lines[++i];
      if (!next?.startsWith("+++ "))
        throw reject("policy", "patch.malformed_diff", "Missing +++ header", {
          suggestions: ["Every `--- a/<path>` line is followed immediately by `+++ b/<path>`."],
        });
      const fresh = diffPath(next.slice(4));
      if (old === "/dev/null" || fresh === "/dev/null")
        throw reject(
          "policy",
          "patch.unsupported_change",
          "File creation and deletion are not authorized by protocol 1",
          {
            suggestions: [
              "Patch only files that already exist and are authorized this turn. Propose a new file as a note action instead, and let the operator create it.",
            ],
          },
        );
      if (old !== fresh)
        throw reject("policy", "patch.malformed_diff", "Old and new patch paths differ", {
          detail: { from: old, to: fresh },
          suggestions: ["`--- a/<path>` and `+++ b/<path>` must name the same path."],
        });
      paths.add(old);
    } else if (line.startsWith("@@ ")) {
      // Consume exactly the line counts the header declares so that body content
      // which merely looks like a header is never mistaken for one.
      const m = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (!m)
        throw reject("policy", "patch.malformed_diff", "Malformed hunk header", {
          detail: { line: line.slice(0, 120) },
          suggestions: [
            "A hunk header is `@@ -<oldStart>,<oldCount> +<newStart>,<newCount> @@`, with real file coordinates.",
          ],
        });
      hunks++;
      let oldRemaining = m[1] === undefined ? 1 : Number(m[1]);
      let newRemaining = m[2] === undefined ? 1 : Number(m[2]);
      while (oldRemaining > 0 || newRemaining > 0) {
        const body = lines[++i];
        if (body === undefined)
          throw reject("policy", "patch.incomplete", "Patch is incomplete: truncated hunk body", {
            detail: {
              hunk: line.slice(0, 120),
              missingOldLines: oldRemaining,
              missingNewLines: newRemaining,
            },
            suggestions: [
              `The hunk header promises ${oldRemaining} more old and ${newRemaining} more new line(s) than the body supplies. Emit the whole hunk, or return status partial with a continuation instead of cutting one short.`,
            ],
          });
        if (body.startsWith("\\")) continue;
        if (body.startsWith("+")) {
          newRemaining--;
          additions++;
        } else if (body.startsWith("-")) {
          oldRemaining--;
          deletions++;
        } else if (body === "" || body.startsWith(" ")) {
          oldRemaining--;
          newRemaining--;
        } else
          throw reject(
            "policy",
            "patch.malformed_diff",
            `Malformed hunk body line: ${body.slice(0, 40)}`,
            {
              detail: { line: body.slice(0, 120) },
              suggestions: [
                "Every hunk body line starts with a space, a plus, or a minus. A blank context line is one space, not an empty line.",
              ],
            },
          );
        if (oldRemaining < 0 || newRemaining < 0)
          throw reject(
            "policy",
            "patch.hunk_counts_mismatch",
            "Hunk body does not match its declared line counts",
            {
              detail: { hunk: line.slice(0, 120) },
              suggestions: [
                "The old count is the number of ' ' and '-' body lines; the new count is the number of ' ' and '+' body lines. Recount both and rewrite the header.",
              ],
            },
          );
      }
    }
  }
  if (!sections || !hunks)
    throw reject("policy", "patch.empty", "Patch contains no complete file section and hunk", {
      detail: { sections, hunks },
      suggestions: [
        "A patch action carries at least one `diff --git` section and one `@@` hunk. If there is nothing to change, return a note action instead of an empty patch.",
      ],
    });
  if (paths.size > maxFiles)
    throw reject(
      "policy",
      "patch.file_count_exceeded",
      `Patch affects ${paths.size} files; limit is ${maxFiles}`,
      {
        detail: { files: [...paths], limit: maxFiles },
        suggestions: [
          `Change at most ${maxFiles} file(s) in one turn. Emit the most important ones now and return status partial with a continuation naming the rest.`,
        ],
      },
    );
  const allowed = new Set(allowedPaths.map(normalizeRepositoryPath));
  for (const path of paths)
    if (!allowed.has(path))
      throw reject("policy", "patch.path_unauthorized", `Unauthorized patch path: ${path}`, {
        detail: { path, allowedPaths: [...allowed] },
        suggestions: [
          allowed.size
            ? `Only ${[...allowed].join(", ")} may be patched this turn. Patch one of those, or return status needs_context with a request_context file ask for ${path}.`
            : `No path is authorized this turn. Return status needs_context with a request_context file ask for ${path}.`,
        ],
      });
  return { paths: [...paths], bytes, additions, deletions };
}
