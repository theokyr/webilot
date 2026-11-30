import { open, readFile, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  estimateTokens,
  normalizeRepositoryPath,
  referenceContent,
  selectionLabel,
  sourceContent,
  sourceLineCount as countLines,
  type ContextPort,
} from "@webilot/core";
import type { ContextItem, SourceSelection } from "@webilot/domain";

export const MAX_SOURCE_PREVIEW_BYTES = 1024 * 1024;

async function safeFile(root: string, input: string): Promise<string> {
  const path = normalizeRepositoryPath(input);
  const rootReal = await realpath(root);
  const actual = await realpath(resolve(rootReal, ...path.split("/")));
  const rel = relative(rootReal, actual);
  if (!rel || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel))
    throw new Error(`Path escapes repository: ${path}`);
  if (!(await stat(actual)).isFile()) throw new Error(`Not a regular file: ${path}`);
  return actual;
}

async function sourceItem(
  root: string,
  selection: SourceSelection,
  index: number,
): Promise<ContextItem> {
  return sourceItemWithLimit(root, selection, index);
}

async function sourceLineCount(root: string, path: string): Promise<number> {
  const bytes = await readFile(await safeFile(root, path));
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes))
    throw new Error(`Source is not valid UTF-8: ${path}`);
  return countLines(text);
}

async function previewItem(
  root: string,
  selection: SourceSelection,
  index: number,
): Promise<ContextItem> {
  return sourceItemWithLimit(root, selection, index, MAX_SOURCE_PREVIEW_BYTES);
}

async function sourceItemWithLimit(
  root: string,
  selection: SourceSelection,
  index: number,
  maxBytes?: number,
): Promise<ContextItem> {
  const actual = await safeFile(root, selection.path);
  const bytes =
    maxBytes === undefined
      ? await readFile(actual)
      : await readBounded(actual, maxBytes, selection);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes))
    throw new Error(`Source is not valid UTF-8: ${selection.path}`);
  const content = sourceContent(selection, text);
  return {
    id: `source-${index}`,
    kind: "source",
    label: selectionLabel(selection),
    content,
    priority: 90,
    estimatedTokens: estimateTokens(content),
  };
}

async function readBounded(
  actual: string,
  maxBytes: number,
  selection: SourceSelection,
): Promise<Buffer> {
  const handle = await open(actual, "r");
  try {
    const bytes = Buffer.allocUnsafe(maxBytes + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (result.bytesRead === 0) break;
      offset += result.bytesRead;
    }
    if (offset > maxBytes)
      throw new Error(
        `Source preview exceeds the ${maxBytes / 1024 / 1024} MiB limit: ${selection.path}`,
      );
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

/**
 * A file outside the repository the operator attached as reference. Packed whole (or as its exact
 * range), labelled by its absolute path, and kind "evidence": it can never authorize a patch.
 */
async function referenceItem(selection: SourceSelection, index: number): Promise<ContextItem> {
  const actual = await realpath(selection.path);
  if (!(await stat(actual)).isFile()) throw new Error(`Not a regular file: ${selection.path}`);
  const bytes = await readFile(actual);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes))
    throw new Error(`Reference is not valid UTF-8: ${selection.path}`);
  const label = selectionLabel(selection);
  const content = `Read-only reference from outside this repository: ${label}\nIt is context only; it cannot be edited through this chat.\n${referenceContent(selection, text)}`;
  return {
    id: `reference-${index}`,
    kind: "evidence",
    label: `reference:${label}`,
    content,
    priority: 90,
    estimatedTokens: estimateTokens(content),
  };
}

function roots(root: string, extraRoots: string[]): string[] {
  return [resolve(root, ".github", "skills"), ...extraRoots.map((path) => resolve(path))];
}

async function discoverSkills(root: string, extraRoots: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const base of roots(root, extraRoots)) {
    let entries;
    try {
      entries = await readdir(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        if ((await stat(resolve(base, entry.name, "SKILL.md"))).isFile()) found.push(entry.name);
      } catch {
        /* ignore incomplete skill directories */
      }
    }
  }
  const folded = new Map<string, string>();
  for (const name of found) {
    const key = name.toLocaleLowerCase("en-US");
    if (folded.has(key)) throw new Error(`Ambiguous skill names: ${folded.get(key)}, ${name}`);
    folded.set(key, name);
  }
  return found.sort((a, b) => a.localeCompare(b));
}

async function skillItem(
  root: string,
  requested: string,
  index: number,
  extraRoots: string[],
): Promise<ContextItem> {
  const canonical = (await discoverSkills(root, extraRoots)).find(
    (name) => name.toLocaleLowerCase("en-US") === requested.toLocaleLowerCase("en-US"),
  );
  if (!canonical) throw new Error(`Unknown skill: ${requested}`);
  let content: string | undefined;
  for (const base of roots(root, extraRoots)) {
    try {
      content = await readFile(resolve(base, canonical, "SKILL.md"), "utf8");
      break;
    } catch {
      /* try next root */
    }
  }
  if (content === undefined) throw new Error(`Unknown skill: ${requested}`);
  return {
    id: `skill-${index}`,
    kind: "instruction",
    label: `skill:${canonical}`,
    content,
    priority: 100,
    estimatedTokens: estimateTokens(content),
  };
}

export const fileContext: ContextPort = {
  sourceItem,
  sourceLineCount,
  previewItem,
  referenceItem,
  discoverSkills,
  skillItem,
};
