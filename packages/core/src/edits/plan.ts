import type { ChangeAction, EditRepair } from "@webilot/domain";
import { normalizeRepositoryPath } from "../context.js";
import { reject } from "../rejection.js";
import { applyEdits, type EditLocation, type EditOp } from "./match.js";
import { renderFileDiff } from "./diff.js";
import { parseLenientDiff } from "./unified.js";

/** What the repository adapter knows about a path a response wants to change. */
export type EditableFile =
  | { status: "existing"; text: string; mode: string }
  | { status: "missing" }
  | { status: "refused"; reason: string };

export interface ChangePlan {
  /** The harness-rendered diff; empty when every change was a no-op. */
  diff: string;
  paths: string[];
  created: string[];
  deleted: string[];
  additions: number;
  deletions: number;
  /** How edits were located when an exact match failed. */
  repairs: EditRepair[];
  /** Lexical leniencies used while reading model-written unified diffs. */
  diffRepairs: string[];
  /** Locally derived cautions, such as added lines that end in whitespace. */
  warnings: string[];
}

interface FileState {
  path: string;
  before: string | null;
  after: string | null;
  mode: string;
}

function safePath(raw: string, action: number): string {
  let path: string;
  try {
    path = normalizeRepositoryPath(raw);
  } catch (e) {
    throw reject("policy", "patch.path_refused", (e as Error).message, {
      detail: { path: raw.slice(0, 200), action },
      suggestions: [
        "Name a repository-relative path with forward slashes and no `.` or `..` parts.",
      ],
    });
  }
  if (path.split("/").some((part) => part.toLowerCase() === ".git"))
    throw reject("policy", "patch.path_refused", `Git metadata cannot be edited: ${path}`, {
      detail: { path, action },
      suggestions: [],
    });
  return path;
}

/**
 * Turns every change action of a response, in order, into one harness-rendered diff. Several
 * actions may touch the same path; each applies to the result of the one before it.
 */
export async function planChanges(
  actions: Array<{ index: number; action: ChangeAction }>,
  read: (path: string) => Promise<EditableFile>,
): Promise<ChangePlan> {
  const files = new Map<string, FileState>();
  const repairs: EditRepair[] = [];
  const diffRepairs = new Set<string>();

  const load = async (path: string, action: number): Promise<FileState> => {
    const known = files.get(path);
    if (known) return known;
    const found = await read(path);
    if (found.status === "refused")
      throw reject("policy", "patch.path_refused", `${path} cannot be changed: ${found.reason}`, {
        detail: { path, action, reason: found.reason },
        suggestions: [
          "Change tracked or new repository files only; ignored, generated, symlinked, and Git-internal paths are refused.",
        ],
      });
    const state: FileState =
      found.status === "existing"
        ? { path, before: found.text, after: found.text, mode: found.mode }
        : { path, before: null, after: null, mode: "100644" };
    files.set(path, state);
    return state;
  };

  const edit = (file: FileState, ops: Array<EditOp & EditLocation>, action: number): void => {
    if (file.after === null)
      throw reject("policy", "edit.not_found", `${file.path} does not exist`, {
        detail: { path: file.path, action },
        suggestions: [
          `Create ${file.path} with a write action, or ask for the right path with a request_context file ask.`,
        ],
      });
    const result = applyEdits(file.after, ops, file.path);
    file.after = result.content;
    for (const applied of result.applied)
      if (applied.tier !== "exact") repairs.push({ path: file.path, ...applied });
  };

  for (const { index, action } of actions) {
    if (action.type === "patch") {
      const parsed = parseLenientDiff(action.unifiedDiff);
      for (const repair of parsed.repairs) diffRepairs.add(repair);
      for (const section of parsed.sections) {
        const file = await load(safePath(section.path, index), index);
        if (section.remove) {
          if (file.after === null)
            throw reject("policy", "edit.not_found", `${file.path} does not exist`, {
              detail: { path: file.path, action: index },
              suggestions: [],
            });
          file.after = null;
          continue;
        }
        if (section.create && file.after === null) {
          // A new file is exactly its added lines; there is nothing to locate.
          const lines = section.hunks.flatMap((hunk) => hunk.lines.replace);
          file.after = lines.length ? `${lines.join("\n")}\n` : "";
          continue;
        }
        if (section.create) diffRepairs.add("creation_of_existing_file_read_as_edit");
        edit(
          file,
          section.hunks.map((hunk, edit) => ({ ...hunk, action: index, edit })),
          index,
        );
      }
      continue;
    }
    const file = await load(safePath(action.path, index), index);
    if (action.type === "write") file.after = action.content;
    else if (action.type === "delete") {
      if (file.after === null)
        throw reject("policy", "edit.not_found", `${file.path} does not exist`, {
          detail: { path: file.path, action: index },
          suggestions: [],
        });
      file.after = null;
    } else
      edit(
        file,
        action.edits.map((op, edit) => ({ ...op, action: index, edit })),
        index,
      );
  }

  const sections: string[] = [];
  const plan: ChangePlan = {
    diff: "",
    paths: [],
    created: [],
    deleted: [],
    additions: 0,
    deletions: 0,
    repairs,
    diffRepairs: [...diffRepairs],
    warnings: [],
  };
  for (const file of files.values()) {
    if (file.before === null && file.after === null) continue;
    if (file.before === null && file.after === "")
      throw reject(
        "policy",
        "edit.invalid",
        `Creating an empty file is unsupported: ${file.path}`,
        {
          detail: { path: file.path },
          suggestions: [
            "Give a new file at least one line, or describe it in a note for the operator.",
          ],
        },
      );
    const rendered = renderFileDiff(file.path, file.before, file.after, file.mode);
    if (!rendered.text) continue;
    sections.push(rendered.text);
    plan.paths.push(file.path);
    if (file.before === null) plan.created.push(file.path);
    if (file.after === null) plan.deleted.push(file.path);
    plan.additions += rendered.additions;
    plan.deletions += rendered.deletions;
    const trailing = rendered.text
      .split("\n")
      .filter(
        (line) => line.startsWith("+") && !line.startsWith("+++") && /[ \t]$/.test(line),
      ).length;
    if (trailing) plan.warnings.push(`${file.path}: ${trailing} added line(s) end in whitespace.`);
  }
  plan.diff = sections.join("");
  return plan;
}
