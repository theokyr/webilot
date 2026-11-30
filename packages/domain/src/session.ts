import type { RequestEnvelope, ResponseEnvelope } from "./protocol.js";
import type { StoredRejection } from "./rejection.js";

export type TemplateId =
  "implement" | "investigate" | "explain" | "repair-patch" | "review" | "compact";
export interface SourceSelection {
  path: string;
  start?: number;
  end?: number | null;
}
export interface PackingProjection {
  included: string[];
  omitted: string[];
  estimatedTokens: number;
  warnings: string[];
}
export interface FileFingerprint {
  path: string;
  exists: boolean;
  kind: "missing" | "file" | "symlink" | "other";
  sha256?: string;
  target?: string;
}
export interface PatchReview {
  paths: string[];
  bytes: number;
  additions: number;
  deletions: number;
  fingerprints: FileFingerprint[];
  checkedAt: string;
  /** Paths changed although no source selection named them. Allowed, but flagged for the operator. */
  unselected?: string[];
  created?: string[];
  deleted?: string[];
  /** How each edit was located when an exact match failed; enumerated and auditable. */
  repairs?: EditRepair[];
  /** Locally derived cautions about the computed diff, such as introduced trailing whitespace. */
  warnings?: string[];
}
export type MatchTier =
  "exact" | "trailing_whitespace" | "indentation" | "line_annotations" | "diff_anchor";
export interface EditRepair {
  path: string;
  action: number;
  edit: number;
  tier: MatchTier;
  line: number;
}
export interface OpenTurn {
  turnId: string;
  requestDigest: string;
  builtAt: string;
  attempts: number;
  destination?: string;
}
export type Refusal =
  | "declined"
  | "not_found"
  | "unsafe_path"
  | "too_large"
  | "budget"
  | "duplicate"
  | "not_allowlisted";
/** One locally derived fixed-string search coordinate: path, line, byte-capped excerpt. */
export interface AskSearchHit {
  path: string;
  line: number;
  excerpt: string;
}
export interface AskEntry {
  id: string;
  turnId: string;
  kind: "file" | "search" | "command";
  /** Locally derived; never the model's own string. */
  display: string;
  reason: string;
  /**
   * `lapsed`: the operator sent the next message without answering it. `superseded`: a reply to
   * a later turn was accepted while it was still pending, so the model has moved on. Neither can
   * be granted; both are reported to the model once, like a refusal.
   */
  status: "pending" | "granted" | "refused" | "answered" | "lapsed" | "superseded";
  refusal?: Refusal;
  /**
   * The turn whose built request carried this entry's evidence — captured command output, or
   * the hit list of an operator-run search, or the one-time report of a refusal or lapse. The
   * chat that received that turn already holds the bytes, so later requests do not repeat them. Absent in projections written before it
   * existed, which re-carries the evidence once more, then retires.
   */
  carriedIn?: string;
  /**
   * The coordinates the operator's own local search produced for a search ask. Coordinates
   * only, never content; an empty list records that the repository had no match. Absent until
   * the operator runs the search, and in projections written before it existed.
   */
  hits?: AskSearchHit[];
  /**
   * For a granted file ask whose range ran past the file's end: the label of the range actually
   * attached, which holds only lines the file has. The model is told once, in the next built
   * request, that it received this instead of what it asked for. Absent when the ask was
   * attached exactly as asked, and in projections written before it existed.
   */
  supplied?: string;
  /** Why `supplied` differs from what was asked: the file ends earlier, or the operator chose. */
  suppliedBy?: "eof" | "operator";
}
/** A path the current chat was sent as source, and the turn that sent it. */
export interface ChatPath {
  path: string;
  turnId: string;
}
export interface Compaction {
  throughTurnId: string;
  sourceTurnId: string;
  sha256: string;
  text: string;
}
/**
 * Where an imported session's transcript came from. Recorded once at import; the pair of
 * `harness` and `sourceSessionId` is the identity a re-run checks, so importing the same
 * source conversation twice yields one session.
 */
export interface ImportProvenance {
  /** Stable source-harness identifier, e.g. "vscode-copilot". */
  harness: string;
  sourceSessionId: string;
  /** The file the conversation was read from, for the operator's own audit. */
  sourcePath: string;
  importedAt: string;
  /** The title the source harness held, before any local de-duplication suffix. */
  sourceTitle?: string;
  /** When the source recorded its own creation time. Event timestamps stay import-time. */
  sourceCreatedAt?: string;
}
export interface SessionState {
  schemaVersion: 1;
  sessionId: string;
  name?: string;
  repositoryRoot: string;
  createdAt: string;
  updatedAt: string;
  task: string;
  /**
   * The turn the task was last set for, so a later request can tell the model the task is
   * carried rather than re-sent. Absent in projections written before it existed.
   */
  taskSetAt?: string;
  acceptanceCriteria: string[];
  /** Optional request-level instruction. Empty disables it. */
  systemPrompt: string;
  template: TemplateId;
  selections: SourceSelection[];
  /**
   * Read-only reference files from outside this repository — another folder or another
   * repository — keyed by their absolute real path. They pack as evidence, never as source, so
   * they authorize no path; they are spent by a build exactly like `selections`. Absent in
   * projections written before it existed, which means none.
   */
  references?: SourceSelection[];
  selectedSkills: string[];
  /**
   * Every repository path this chat has been sent as source since its epoch began. Building a
   * request spends the staged selections, but the chat still holds those bytes, so these paths
   * stay in `allowedPaths` until a handoff starts a new chat. Absent in projections written
   * before it existed, which means none.
   */
  chatPaths?: ChatPath[];
  nextTurn: number;
  /** The request that authorized the accepted response, not the outstanding one; see openTurns. */
  activeRequest?: RequestEnvelope;
  activeResponse?: ResponseEnvelope;
  activePatch?: string;
  patchReview?: PatchReview;
  projection?: PackingProjection;
  continuation?: { turnId: string; text: string };
  openTurns: OpenTurn[];
  activeTurnId?: string;
  askLedger: AskEntry[];
  /** The refusal a still-open turn last received. Absent in projections written before it existed. */
  lastRejection?: StoredRejection;
  compactions: Compaction[];
  handoff?: { armed: true; throughTurnId?: string };
  /** Present only on sessions converted from another harness's transcript. */
  importedFrom?: ImportProvenance;
  /** Local operator affordance; never enters a protocol envelope. */
  chatEpoch: number;
  epochStartTurn: string;
  lastEventHash: string;
}
export interface SessionEvent {
  type: string;
  at: string;
  sessionId: string;
  previousHash: string;
  [key: string]: unknown;
}
