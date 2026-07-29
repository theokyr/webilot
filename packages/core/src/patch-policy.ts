import { normalizeRepositoryPath } from "./context.js";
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
    throw new Error(`Diff path lacks a/ or b/ prefix: ${value}`);
  return normalizeRepositoryPath(value.slice(2));
}
export function inspectPatch(patch: string, allowedPaths: string[], maxFiles: number): PatchFacts {
  const bytes = Buffer.byteLength(patch, "utf8");
  if (bytes > 131072) throw new Error("Combined patch exceeds 131,072 byte limit");
  if (!patch.endsWith("\n")) throw new Error("Patch is incomplete: missing final newline");
  if (unsupported.test(patch))
    throw new Error("Binary, rename, copy, and mode changes are unsupported");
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
      if (!m) throw new Error("Malformed diff --git header");
      const a = normalizeRepositoryPath(m[1]!);
      const b = normalizeRepositoryPath(m[2]!);
      if (a !== b) throw new Error("Rename-like patch is unsupported");
      paths.add(a);
    } else if (line.startsWith("--- ")) {
      const old = diffPath(line.slice(4));
      const next = lines[++i];
      if (!next?.startsWith("+++ ")) throw new Error("Missing +++ header");
      const fresh = diffPath(next.slice(4));
      if (old === "/dev/null" || fresh === "/dev/null")
        throw new Error("File creation and deletion are not authorized by protocol 1");
      if (old !== fresh) throw new Error("Old and new patch paths differ");
      paths.add(old);
    } else if (line.startsWith("@@ ")) {
      // Consume exactly the line counts the header declares so that body content
      // which merely looks like a header is never mistaken for one.
      const m = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (!m) throw new Error("Malformed hunk header");
      hunks++;
      let oldRemaining = m[1] === undefined ? 1 : Number(m[1]);
      let newRemaining = m[2] === undefined ? 1 : Number(m[2]);
      while (oldRemaining > 0 || newRemaining > 0) {
        const body = lines[++i];
        if (body === undefined) throw new Error("Patch is incomplete: truncated hunk body");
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
        } else throw new Error(`Malformed hunk body line: ${body.slice(0, 40)}`);
        if (oldRemaining < 0 || newRemaining < 0)
          throw new Error("Hunk body does not match its declared line counts");
      }
    }
  }
  if (!sections || !hunks) throw new Error("Patch contains no complete file section and hunk");
  if (paths.size > maxFiles)
    throw new Error(`Patch affects ${paths.size} files; limit is ${maxFiles}`);
  const allowed = new Set(allowedPaths.map(normalizeRepositoryPath));
  for (const path of paths)
    if (!allowed.has(path)) throw new Error(`Unauthorized patch path: ${path}`);
  return { paths: [...paths], bytes, additions, deletions };
}
