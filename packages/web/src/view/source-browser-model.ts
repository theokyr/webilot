import type { Selection } from "@webilot/server";

export interface FileNode {
  kind: "file";
  name: string;
  path: string;
}

export interface DirectoryNode {
  kind: "directory";
  name: string;
  path: string;
  children: TreeNode[];
}

export type TreeNode = FileNode | DirectoryNode;

interface MutableDirectory {
  name: string;
  path: string;
  directories: Map<string, MutableDirectory>;
  files: FileNode[];
}

const compare = (a: TreeNode, b: TreeNode): number => {
  if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
  return a.name.localeCompare(b.name, undefined, { numeric: true }) || a.path.localeCompare(b.path);
};

/** Builds a deterministic hierarchy without changing the repository-relative file paths. */
export function buildFileTree(paths: readonly string[]): TreeNode[] {
  const root: MutableDirectory = {
    name: "",
    path: "",
    directories: new Map(),
    files: [],
  };
  for (const path of paths) {
    const parts = path.split("/");
    let parent = root;
    for (const [index, name] of parts.slice(0, -1).entries()) {
      const directoryPath = parts.slice(0, index + 1).join("/");
      let child = parent.directories.get(name);
      if (!child) {
        child = {
          name,
          path: directoryPath,
          directories: new Map(),
          files: [],
        };
        parent.directories.set(name, child);
      }
      parent = child;
    }
    parent.files.push({ kind: "file", name: parts.at(-1) ?? path, path });
  }
  const finish = (directory: MutableDirectory): TreeNode[] =>
    [
      ...[...directory.directories.values()].map((child): DirectoryNode => ({
        kind: "directory",
        name: child.name,
        path: child.path,
        children: finish(child),
      })),
      ...directory.files,
    ].sort(compare);
  return finish(root);
}

export interface DecodedPreview {
  lines: string[];
  finalNewline: boolean;
}

const EOF = /(?:^|\n)\[\[webilot:eof final-newline-(present|absent)\]\]$/;

/** Removes only the packer's terminal metadata line; source lines remain byte-for-byte text. */
export function decodeFilePreview(content: string): DecodedPreview {
  const match = EOF.exec(content);
  if (!match) throw new Error("The source preview is missing its EOF metadata");
  const source = content.slice(0, match.index);
  return { lines: source.split("\n"), finalNewline: match[1] === "present" };
}

/** Counts source lines whether or not this packed excerpt reaches EOF and therefore has metadata. */
export function filePreviewLineCount(content: string): number {
  const match = EOF.exec(content);
  return content.slice(0, match?.index ?? content.length).split("\n").length;
}

export interface DraftRange {
  start: number;
  end: number;
}

export function draftRange(anchor: number, active: number): DraftRange {
  return { start: Math.min(anchor, active), end: Math.max(anchor, active) };
}

export function selectionCoversLine(
  selection: Selection,
  line: number,
  lineCount: number,
): boolean {
  const start = selection.start ?? 1;
  const end =
    selection.start === undefined || selection.end === null
      ? lineCount
      : (selection.end ?? selection.start);
  return line >= start && line <= end;
}

export function selectionsForPath(selections: readonly Selection[], path: string): Selection[] {
  return selections.filter((selection) => selection.path === path);
}
