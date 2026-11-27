/**
 * The wire contract between @webilot/server and packages/web.
 *
 * Types only, and deliberately import-free: the browser package resolves nothing but this file,
 * so it can never reach zod, the engine, node:fs, or git. Every shape below is restated rather
 * than re-exported from @webilot/domain for exactly that reason; the server proves the two
 * agree by assigning domain values into these types.
 */

export type ContractVersion = "webilot-web/1";
export type ContextKind = "instruction" | "source" | "evidence";
export type TemplateId =
  | "implement"
  | "investigate"
  | "explain"
  | "repair-patch"
  | "review"
  | "compact";
export type ResponseStatus = "complete" | "needs_context" | "partial";
export type Refusal =
  | "declined"
  | "not_found"
  | "unsafe_path"
  | "too_large"
  | "budget"
  | "duplicate"
  | "not_allowlisted";

export type ContextAsk =
  | {
      ask: "file";
      path: string;
      start?: number | undefined;
      end?: number | null | undefined;
      reason: string;
    }
  | { ask: "search"; query: string; scope?: string | undefined; reason: string }
  /** Legacy untyped ask, normalized at receipt. `"ask" in a` is the discriminating test. */
  | { path: string; reason: string };

export type ResponseAction =
  | { type: "patch"; summary: string; unifiedDiff: string }
  | { type: "edit"; path: string; summary: string; edits: { find: string; replace: string }[] }
  | { type: "write"; path: string; summary: string; content: string }
  | { type: "delete"; path: string; summary: string }
  | { type: "request_context"; requests: ContextAsk[] }
  | {
      type: "request_command";
      argv: string[];
      purpose: string;
      expect: "stdout" | "stderr" | "both" | "exit_code";
    }
  | { type: "compaction"; digest: string; coveredTurns: string[] }
  | { type: "suggest_command"; command: string; purpose: string }
  /** Exactly one of `text` and `message` is present; read it with the two-branch fallback. */
  | { type: "note"; text?: string | undefined; message?: string | undefined };

/** The boundary that refused a candidate response, ordered as the receive path evaluates them. */
export type RejectionStage =
  "frame" | "json" | "binding" | "budget" | "schema" | "policy" | "git" | "harness";
export interface RejectionIssue {
  /** Enumerated by the harness. Branch on it; never parse the message. */
  code: string;
  message: string;
  detail?: Record<string, string | number | string[]> | undefined;
  /** Empty when the harness could not derive a correction it was confident about. */
  suggestions: string[];
}
/** The copyable `webilot/1` rejection envelope, exactly as it is handed to the chat. */
export interface RejectionEnvelope {
  protocol: "webilot/1";
  kind: "rejection";
  sessionId: string;
  turnId: string | null;
  requestDigest: string | null;
  stage: RejectionStage;
  errors: RejectionIssue[];
  openTurns: Array<{ turnId: string; requestDigest: string }>;
  retry: string;
}
export interface StoredRejection {
  turnId?: string;
  at: string;
  envelope: RejectionEnvelope;
}

export interface Selection {
  /** 1-based, and the value POST /api/context/remove accepts. */
  index: number;
  label: string;
  path: string;
  start?: number;
  end?: number | null;
}
export interface OpenTurn {
  turnId: string;
  requestDigest: string;
  builtAt: string;
  attempts: number;
  destination?: string;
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
  unselected?: string[];
  created?: string[];
  deleted?: string[];
  repairs?: { path: string; action: number; edit: number; tier: string; line: number }[];
  warnings?: string[];
}
export interface AskEntry {
  id: string;
  turnId: string;
  kind: "file" | "search" | "command";
  /** Locally derived. Never re-parse it back into a path or an argument vector. */
  display: string;
  /** Model prose. Render it as untrusted. */
  reason: string;
  status: "pending" | "granted" | "refused" | "answered";
  refusal?: Refusal;
}
export interface CompactionRef {
  throughTurnId: string;
  sourceTurnId: string;
  sha256: string;
}
export interface AcceptedResponse {
  turnId: string;
  status: ResponseStatus;
  summary: string;
  /** Model prose addressed to the operator. Render it as chat, and as untrusted. */
  message?: string;
  actions: ResponseAction[];
  resolvedStale: boolean;
}
export interface SessionEvent {
  type: string;
  at: string;
  sessionId: string;
  previousHash: string;
  [key: string]: unknown;
}

/** Small by construction: the patch body, the request bytes, and event history are fetched. */
export interface Snapshot {
  rev: number;
  /** An engine call is outstanding, so this view may be mid-operation. */
  busy: boolean;
  hasSession: boolean;
  repo: { root: string; name: string; branch: string; dirty: boolean };
  session?: {
    id: string;
    name?: string;
    createdAt: string;
    updatedAt: string;
    chatEpoch: number;
    epochStartTurn: string;
  };
  task: string;
  acceptanceCriteria: string[];
  /** Empty disables the request-level system prompt. */
  systemPrompt: string;
  template: TemplateId;
  selections: Selection[];
  skills: { available: string[]; selected: string[] };
  nextTurn: number;
  openTurns: OpenTurn[];
  activeTurnId?: string;
  projection?: PackingProjection;
  response?: AcceptedResponse;
  patchReview?: PatchReview;
  /** The rev at which the active patch last changed; fetch the body from /api/session/patch. */
  patchRev?: number;
  asks: AskEntry[];
  compactions: CompactionRef[];
  handoffArmed: boolean;
  continuation?: { turnId: string };
  /** The refusal a still-open turn last received, and the notice the operator may hand back. */
  rejection?: StoredRejection;
}

export interface MutationResult {
  rev: number;
  snapshot: Snapshot;
}
export interface SkillResult extends MutationResult {
  canonical: string;
}
export interface BuildResult extends MutationResult {
  turnId: string;
  requestDigest: string;
  /** The exact bytes to paste into the web chat. */
  json: string;
  bytes: number;
  included: string[];
  omitted: string[];
  warnings: string[];
  secretWarnings: string[];
}
/**
 * POST /api/request/:turnId/copy. Re-offers an open turn's persisted bytes and allocates nothing,
 * but records one `request_disclosed` per call, which is why the route is not a GET.
 */
export interface CopyResult extends MutationResult {
  turnId: string;
  requestDigest: string;
  /** The persisted bytes, refused outright unless their recomputed digest is the recorded one. */
  json: string;
  bytes: number;
  secretWarnings: string[];
}
export interface ReceiveResult extends MutationResult {
  turnId: string;
  /** The bound turn was not the newest open one. Render it loudly. */
  resolvedStale: boolean;
  status: ResponseStatus;
  summary: string;
  message?: string;
  actions: ResponseAction[];
  /** Facts about the accepted candidate, such as a reply that ran past its stated budget. */
  warnings: string[];
  patchReview?: PatchReview;
}
/**
 * POST /api/response/rejection/copy. Hands back the stored refusal for pasting into the chat,
 * and records one `rejection_disclosed` per call, which is why the route is not a GET.
 */
export interface RejectionCopyResult extends MutationResult {
  /** The exact bytes to paste into the web chat. */
  json: string;
  envelope: RejectionEnvelope;
  bytes: number;
  secretWarnings: string[];
}
export interface CommandResult extends MutationResult {
  code: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
}
export interface CompactResult extends MutationResult {
  turnId: string;
  json: string;
}
export interface ShutdownResult {
  ok: true;
}

export interface Health {
  ok: true;
  contract: ContractVersion;
  repoRoot: string;
  repoName: string;
  branch: string;
  dirty: boolean;
  pid: number;
  port: number;
  /** False unless the process was started with --allow-commands; POST /api/asks/:id/run 403s. */
  commandsEnabled: boolean;
}
export interface LockOwner {
  /** Where the lock lives, so manual recovery stays available alongside POST /api/sessions/unlock. */
  path: string;
  pid?: number;
  hostname?: string;
  at?: string;
  /**
   * Whether the recorded process still exists. Present only when the lock names this same host
   * and a pid — liveness on another machine is not observable from here, and its absence must
   * never be read as "safe to unlock".
   */
  live?: boolean;
}
export interface SessionListEntry {
  sessionId: string;
  name?: string;
  createdAt?: string;
  updatedAt?: string;
  task?: string;
  nextTurn?: number;
  openTurns?: number;
  current: boolean;
  locked: LockOwner | null;
  readable: boolean;
  loadError?: string;
  /** The listing does not verify the event chain. Say so in the UI. */
  verified: false;
}
export interface TemplateEntry {
  id: TemplateId;
  text: string;
}
export interface SkillEntry {
  name: string;
  selected: boolean;
}
export interface PreviewItem {
  id: string;
  kind: ContextKind;
  label: string;
  estimatedTokens: number;
}
export interface RequestPreview {
  included: PreviewItem[];
  omitted: PreviewItem[];
  estimatedTokens: number;
  allowedPaths: string[];
  bytes: number;
  secretWarnings: string[];
  /** The turn a build would allocate. Previewing allocates nothing. */
  turnId: string;
}
export interface FilePreview {
  label: string;
  /** The exact bytes that would be packed, including the [[webilot:eof …]] sentinel. */
  content: string;
  estimatedTokens: number;
  kind: ContextKind;
}
export interface HandoffPreview {
  content: string;
  estimatedTokens: number;
  detailLevel: 1 | 2 | 3 | 4;
}
export interface SearchHit {
  path: string;
  line: number;
  excerpt: string;
}
export interface TurnArtifacts {
  turnId: string;
  /** Artifact suffixes; fetch one at /api/session/turns/<turnId>/<suffix>. */
  artifacts: string[];
}
export interface TurnInventory {
  turns: TurnArtifacts[];
  /** Raw candidates that bound to no turn; fetch at /api/session/turns/inbox/<name>. */
  inbox: string[];
}

export interface RevBody {
  rev: number;
}
export interface CreateSessionBody extends RevBody {
  name?: string;
}
export interface ResumeSessionBody extends RevBody {
  query: string;
}
export interface CopySessionBody extends RevBody {
  name?: string;
}
export interface SetNameBody extends RevBody {
  name: string;
}
export interface SetTaskBody extends RevBody {
  task: string;
}
export interface SetCriteriaBody extends RevBody {
  criteria: string[];
}
export interface SetTemplateBody extends RevBody {
  template: TemplateId;
}
export interface AddContextBody extends RevBody {
  /** `path`, `path:12`, `path:12-40`, or `path:12-` for open-ended. */
  spec: string;
}
export type AddStructuredContextBody =
  | (RevBody & { mode: "whole"; path: string })
  | (RevBody & { mode: "range"; path: string; start: number; end: number | null });
export interface RemoveContextBody extends RevBody {
  /** A 1-based index, a path, or a selection label. */
  value: string;
}
export interface AddSkillBody extends RevBody {
  name: string;
}
export interface RemoveSkillBody extends RevBody {
  name: string;
}
export interface LabelTurnBody extends RevBody {
  /** Empty clears the label. */
  destination: string;
}
export interface DiscardTurnBody extends RevBody {
  reason?: string;
}
export interface ReceiveBody extends RevBody {
  /** Byte-exact: no trim, no CRLF normalization, no re-serialization. */
  raw: string;
}
export interface GrantAskBody extends RevBody {
  /** A narrowed selection spec; omitted grants the ask as the model framed it. */
  spec?: string;
}
/**
 * POST /api/asks/grant-all. One gesture grants every pending `file` ask; search and command
 * asks keep their own flows. A grant that fails locally is reported per ask, not fatal.
 */
export interface GrantAllResult extends MutationResult {
  granted: string[];
  failed: { id: string; display: string; error: string }[];
}
export interface DenyAskBody extends RevBody {
  refusal: Refusal;
}
export interface AttachOutputBody extends RevBody {
  stdout: string;
  stderr: string;
  exitCode: number;
}
export interface RunCommandBody extends RevBody {
  argv: string[];
}
export interface ArmHandoffBody extends RevBody {
  on: boolean;
}

export type ErrorCode =
  | "bad-request"
  | "unauthorized"
  | "forbidden"
  | "not-found"
  | "method-not-allowed"
  | "unsupported-media-type"
  | "payload-too-large"
  | "stale"
  | "no-session"
  | "rejected"
  | "engine"
  | "internal";
export interface ErrorBody {
  code: ErrorCode;
  /** For `engine` and `rejected` this is the engine's own sentence, verbatim. Render it as is. */
  message: string;
  /** Present on `stale`: the revision the server is actually at. */
  rev?: number;
  /**
   * Present on `rejected`: the same envelope the operator may hand back to the chat. Read the
   * stage and the codes from here rather than matching the message.
   */
  rejection?: RejectionEnvelope;
}

export type StreamEventName = "snapshot" | "event" | "desync" | "bye";
export interface DesyncPayload {
  /** State could not be streamed incrementally; refetch /api/snapshot and /api/session/events. */
  reason: string;
}
export interface ByePayload {
  reason: string;
}
