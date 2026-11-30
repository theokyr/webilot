import type { EditableFile } from "./edits/plan.js";
import type {
  ContextItem,
  FileFingerprint,
  SessionEvent,
  SessionState,
  SourceSelection,
} from "@webilot/domain";

export interface ContextPort {
  sourceItem(root: string, selection: SourceSelection, index: number): Promise<ContextItem>;
  /** The number of lines a range into this repository file may name. */
  sourceLineCount(root: string, path: string): Promise<number>;
  /** Bounded source read for an interactive preview; it grants no selection or authority. */
  previewItem(root: string, selection: SourceSelection, index: number): Promise<ContextItem>;
  /**
   * A read-only file outside the repository, named by an absolute path. It packs as evidence,
   * never as source, so it can authorize no path.
   */
  referenceItem(selection: SourceSelection, index: number): Promise<ContextItem>;
  discoverSkills(root: string, extraRoots: string[]): Promise<string[]>;
  skillItem(root: string, name: string, index: number, extraRoots: string[]): Promise<ContextItem>;
}

export interface RepositoryInfo {
  root: string;
  rootName: string;
  branch: string;
  dirty: boolean;
}

export interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface SearchHit {
  path: string;
  line: number;
  excerpt: string;
}

export interface RepositoryPort {
  inspect(root: string): Promise<RepositoryInfo>;
  checkPatch(root: string, patch: string): Promise<ProcessResult>;
  applyPatch(root: string, patch: string): Promise<ProcessResult>;
  fingerprintPaths(root: string, paths: string[]): Promise<FileFingerprint[]>;
  /** Tracked and visible untracked files after repository-ignore and generated-directory policy. */
  listFiles(root: string): Promise<string[]>;
  /**
   * A path a response wants to change: its current text, or that it does not exist yet and may be
   * created, or why it may not be changed at all (ignored, generated, symlinked, not a file).
   */
  readEditable(root: string, path: string): Promise<EditableFile>;
  /** Fixed-string only; a model-supplied regular expression is an unreviewable filter. */
  searchFixed(root: string, query: string, scope?: string): Promise<SearchHit[]>;
}

export interface ProcessPort {
  run(
    root: string,
    argv: string[],
    env: Record<string, string>,
    timeoutMs: number,
    maxBytes: number,
  ): Promise<ProcessResult & { truncated: boolean; durationMs: number }>;
}

export interface SessionSummary {
  sessionId: string;
  name?: string;
  state?: SessionState;
  loadError?: string;
}

export interface ReadEventsOptions {
  /** Event hash to resume after; the hash itself is not returned. */
  after?: string;
  limit?: number;
}

export interface SessionStorePort {
  create(name?: string, source?: SessionState): Promise<SessionState>;
  list(): Promise<SessionState[]>;
  /** Every session directory, each reporting whether it loaded and why it did not. */
  summaries(): Promise<SessionSummary[]>;
  resolve(query: string): Promise<SessionState>;
  load(id: string, verify?: boolean): Promise<SessionState>;
  /** Returns the acquired lock path so a caller can acquire the next lock before releasing it. */
  acquire(id: string): Promise<string>;
  release(path?: string): Promise<void>;
  /**
   * Operator-driven stale-lock recovery. Refuses a lock this process holds, and asserts nothing
   * about whether the recorded owner is still alive.
   */
  breakLock(id: string): Promise<void>;
  /** Best-effort release usable from synchronous exit handlers. */
  releaseSync(): void;
  artifact(id: string, name: string, data: string): Promise<void>;
  readArtifact(id: string, name: string): Promise<string>;
  inbox(id: string, name: string, data: string): Promise<void>;
  readEvents(id: string, options?: ReadEventsOptions): Promise<SessionEvent[]>;
  commit(state: SessionState, event: Record<string, unknown>): Promise<void>;
}
