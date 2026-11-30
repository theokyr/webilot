/**
 * The one client contract. The browser console and the VS Code chat render the same `ChatState`
 * and send the same `ClientCommand`s, whatever carries them (HTTP and SSE, or postMessage through
 * the extension host).
 *
 * This module is types and constants only and imports nothing, so the dependency-free UI bundle
 * can use it. Everything a client renders arrives pre-shaped, and everything model-authored
 * arrives already flagged `untrusted`, so no renderer has to remember which strings came out of
 * a web chat.
 */

export interface ChipView {
  /** What the chip shows. */
  label: string;
  /** What removal posts back, verbatim. */
  value: string;
  kind: "source" | "skill";
}

export interface PackedItemView {
  kind: string;
  label: string;
  tokens: number;
}

export interface ActionRowView {
  label: string;
  text: string;
  untrusted: boolean;
  /**
   * Prose rows render through the webview's DOM-building markdown renderer; rows carrying
   * literal artifacts (argument vectors, shell strings) stay byte-exact plain text.
   */
  markdown: boolean;
}

/** A locally derived `git grep` coordinate for a search ask the operator ran. */
export interface SearchHitView {
  path: string;
  line: number;
  excerpt: string;
}

export interface AskView {
  id: string;
  kind: string;
  display: string;
  status: string;
  refusal?: string;
  reason: string;
  /** A pending file ask may be granted exactly as locally resolved. */
  canGrant: boolean;
  /** A pending search ask may be run locally; hits arrive on the next state. */
  canSearch: boolean;
  /** Every pending ask may be refused with a typed reason. */
  canDeny: boolean;
  /** Present once the operator ran a pending search ask. Each hit grants as one coordinate. */
  hits?: SearchHitView[];
}

export interface DiffLineView {
  kind: "add" | "del" | "hunk" | "meta" | "ctx";
  text: string;
}

export interface ActionCardView {
  title: string;
  badges: string[];
  rows: ActionRowView[];
  danger: boolean;
  asks: AskView[];
  diff: DiffLineView[];
  /** Offered on the accepted patch card only; applying reuses the harness's own review. */
  offerApply: boolean;
  /** How many of this card's file asks one "Accept all" gesture would grant; 0 hides it. */
  grantAll: number;
}

export interface OperatorTurnView {
  turnId: string;
  task: string;
  /** The operator's own words for this one message, when there were any. */
  message?: string;
  /** False when this message repeated a task an earlier message already sent. */
  taskChanged: boolean;
  criteria: string[];
  templateId: string;
  items: PackedItemView[];
  allowedPaths: string[];
  digest: string;
  open: boolean;
  expired: boolean;
  discarded: boolean;
  rejected: number;
  builtAt?: string;
  destination?: string;
}

export interface ModelTurnView {
  turnId: string;
  status: string;
  summary: string;
  message?: string;
  stale: boolean;
  applied: boolean;
  answeredAt?: string;
  actions: ActionCardView[];
  continuation?: string;
}

export interface TurnView {
  turnId: string;
  operator?: OperatorTurnView;
  model?: ModelTurnView;
  error?: string;
}

export interface RejectionErrorView {
  code: string;
  message: string;
  suggestions: string[];
}

export interface RejectionView {
  stage: string;
  turnId?: string;
  /** The refused turn is still open, so a corrected reply can bind to it. */
  turnOpen: boolean;
  /** A built message already carried this refusal to the model. */
  carried: boolean;
  message: string;
  errors: RejectionErrorView[];
  /** A harness-stage refusal is local diagnosis; there is nothing useful to paste back. */
  offerCopy: boolean;
}

export interface TemplateView {
  id: string;
  text: string;
  selected: boolean;
}

/** A still-pending ask, surfaced next to the composer so granting needs no transcript scroll. */
export interface PendingAskView {
  id: string;
  kind: string;
  display: string;
  /** Model prose; rendered as untrusted text. */
  reason: string;
  canGrant: boolean;
  canSearch: boolean;
  /** Persisted hits of an already-run search ask; each grants as one coordinate. */
  hits?: SearchHitView[];
}

export interface RepoView {
  /** Stable identifier of a canonical repository root within one host. */
  id: string;
  name: string;
  branch: string;
  dirty: boolean;
  root: string;
}

export interface ChatState {
  type: "state";
  /**
   * Which host process produced this state. `version` counts within one process only, so a
   * client compares versions only between states of the same instance.
   */
  instance: string;
  version: number;
  busy: boolean;
  connected: boolean;
  /** Why the chat is disconnected, when it is. */
  reason?: string;
  session: { id: string; label: string; epoch: number; epochStart: string } | null;
  repo: RepoView | null;
  /**
   * Every pending ask, newest turn first. Building a message lapses whatever is still pending
   * and a later reply supersedes older asks, so this is exactly what one gesture may answer.
   */
  pendingAsks: PendingAskView[];
  task: string;
  chips: ChipView[];
  criteria: string[];
  systemPrompt: string;
  templates: TemplateView[];
  preview: { tokens: number; omitted: number } | null;
  openTurns: { turnId: string; attempts: number; builtAt: string }[];
  /**
   * Changes exactly when the transcript does. A stream may omit `transcript` from a state whose
   * `transcriptRev` equals the previous one it sent; the client keeps the one it holds.
   */
  transcriptRev: string;
  transcript: TurnView[];
  rejection: RejectionView | null;
  flags: string[];
  handoffArmed: boolean;
}

export type Tone = "ok" | "warn" | "danger";
export interface Notice {
  text: string;
  tone: Tone;
}

/**
 * Asked for before a gesture that discloses bytes or touches the worktree. The client shows it
 * as a modal and, only on the operator's confirmation, resends the same command with
 * `confirmed: true`. Nothing is built, copied, or changed until then.
 */
export interface Confirm {
  title: string;
  detail: string;
  action: string;
  danger?: boolean;
  /**
   * Echoed back with `confirmed: true`. It names exactly what the dialog showed — the request
   * digest of a send, the patch of an apply — and the host refuses if that has since changed.
   */
  token?: string;
}

export const REFUSALS = [
  { value: "declined", detail: "You are simply not granting this" },
  { value: "not_found", detail: "No such file exists here" },
  { value: "unsafe_path", detail: "The path itself should not be disclosed" },
  { value: "too_large", detail: "Attaching it would not fit sensibly" },
  { value: "budget", detail: "The context budget has no room for it" },
  { value: "duplicate", detail: "It is already in context" },
] as const;
export type RefusalValue = (typeof REFUSALS)[number]["value"];

/** Gestures a client sends to the host. Every one names its repository through the channel it rides. */
export type ClientCommand =
  /**
   * The next message. With no task set, `text` becomes the task; otherwise it is this turn's
   * operator message and the task stays as it is.
   */
  | { type: "send"; text: string; confirmed?: boolean; token?: string }
  /** Replaces the standing task. An empty text is refused. */
  | { type: "setTask"; text: string }
  | { type: "accept"; raw: string }
  | { type: "setCriteria"; lines: string[] }
  | { type: "setSystemPrompt"; text: string }
  | { type: "setTemplate"; id: string }
  | { type: "setSkills"; names: string[] }
  /** Repository-relative or absolute paths; the host resolves them against its canonical root. */
  | {
      type: "attach";
      paths: string[];
      range?: { start: number; end: number | null };
      confirmed?: boolean;
    }
  /** Whole-file selections become exactly `paths`; line-range selections are left alone. */
  | { type: "syncFiles"; paths: string[] }
  | { type: "removeChip"; value: string; kind: "source" | "skill" }
  | { type: "clearContext" }
  | { type: "copyTurn"; turnId: string; confirmed?: boolean }
  | { type: "discardTurn"; turnId: string; confirmed?: boolean }
  | { type: "applyPatch"; confirmed?: boolean; token?: string }
  | { type: "grantAsk"; id: string }
  | { type: "grantAllAsks" }
  /** Every pending ask answered at once: file asks granted, unrun searches run. */
  | { type: "acceptAllAsks" }
  /** Grants a search ask as one locally derived coordinate the operator clicked. */
  | { type: "grantAskHit"; id: string; path: string; line: number }
  | { type: "searchAsk"; id: string }
  | { type: "denyAsk"; id: string; reason: RefusalValue }
  | { type: "copyRejection" }
  | { type: "dismissRejection" }
  | { type: "newChat"; confirmed?: boolean }
  | { type: "switchSession"; id: string }
  | { type: "armHandoff"; on: boolean }
  | { type: "importCopilotChat" };

export type CommandResult =
  | {
      ok: true;
      notice?: Notice;
      /** Bytes the client must place on the clipboard, at the operator's own gesture. */
      copy?: string;
      /** Not done yet: confirm, then resend with `confirmed: true`. */
      confirm?: Confirm;
      /** A pasted reply was accepted; the client may clear its paste buffer. */
      accepted?: boolean;
    }
  | { ok: false; error: string; notice?: Notice; copy?: string };

/** A ranked repository path with the matched character positions, for highlighting. */
export interface FileHit {
  path: string;
  positions: number[];
}
export interface FileSearch {
  items: FileHit[];
  total: number;
  truncated: boolean;
}
export interface SessionView {
  id: string;
  label: string;
  description: string;
  current: boolean;
}
export interface PatchFileView {
  path: string;
  before: string | null;
  after: string | null;
}

/** Read-only questions a client asks; none of them changes anything. */
export type ClientQuery =
  | { type: "files"; query: string; limit?: number; offset?: number }
  | { type: "allFiles" }
  | { type: "tree"; dir: string }
  | { type: "skills" }
  | { type: "sessions" }
  | { type: "patchFiles" };

export interface QueryResults {
  files: FileSearch;
  allFiles: { paths: string[]; selected: string[] };
  tree: { dirs: string[]; files: string[] };
  skills: { available: string[]; selected: string[] };
  sessions: SessionView[];
  patchFiles: PatchFileView[];
}

/** Every command type, in a fixed order. Also the input to the host compatibility fingerprint. */
export const COMMAND_TYPES: readonly ClientCommand["type"][] = [
  "send",
  "setTask",
  "accept",
  "setCriteria",
  "setSystemPrompt",
  "setTemplate",
  "setSkills",
  "attach",
  "syncFiles",
  "removeChip",
  "clearContext",
  "copyTurn",
  "discardTurn",
  "applyPatch",
  "grantAsk",
  "grantAllAsks",
  "acceptAllAsks",
  "grantAskHit",
  "searchAsk",
  "denyAsk",
  "copyRejection",
  "dismissRejection",
  "newChat",
  "switchSession",
  "armHandoff",
  "importCopilotChat",
];
export const QUERY_TYPES: readonly ClientQuery["type"][] = [
  "files",
  "allFiles",
  "tree",
  "skills",
  "sessions",
  "patchFiles",
];
const COMMANDS: ReadonlySet<string> = new Set(COMMAND_TYPES);

export const isCommandType = (type: unknown): type is ClientCommand["type"] =>
  typeof type === "string" && COMMANDS.has(type);
