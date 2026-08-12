import type { RequestEnvelope, ResponseEnvelope } from "./protocol.js";
import type { StoredRejection } from "./rejection.js";

export type TemplateId =
  | "implement"
  | "investigate"
  | "explain"
  | "repair-patch"
  | "review"
  | "compact";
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
  status: "pending" | "granted" | "refused" | "answered";
  refusal?: Refusal;
  /**
   * The turn whose built request carried this entry's evidence — captured command output, or
   * the hit list of an operator-run search. The chat that received that turn already holds the
   * bytes, so later requests do not repeat them. Absent in projections written before it
   * existed, which re-carries the evidence once more, then retires.
   */
  carriedIn?: string;
  /**
   * The coordinates the operator's own local search produced for a search ask. Coordinates
   * only, never content; an empty list records that the repository had no match. Absent until
   * the operator runs the search, and in projections written before it existed.
   */
  hits?: AskSearchHit[];
}
export interface Compaction {
  throughTurnId: string;
  sourceTurnId: string;
  sha256: string;
  text: string;
}
export interface SessionState {
  schemaVersion: 1;
  sessionId: string;
  name?: string;
  repositoryRoot: string;
  createdAt: string;
  updatedAt: string;
  task: string;
  acceptanceCriteria: string[];
  /** Optional request-level instruction. Empty disables it. */
  systemPrompt: string;
  template: TemplateId;
  selections: SourceSelection[];
  selectedSkills: string[];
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
