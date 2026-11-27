/**
 * The messages the extension host and the webview exchange.
 *
 * The webview imports nothing from `@webilot/*`: everything it renders arrives pre-shaped
 * through these types, and everything model-authored arrives already flagged `untrusted` so the
 * renderer never has to remember which strings came out of a web chat.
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

export interface ChatState {
  type: "state";
  version: number;
  busy: boolean;
  connected: boolean;
  /** Why the sidebar is disconnected, when it is. */
  reason?: string;
  session: { label: string; epoch: number; epochStart: string } | null;
  repo: { name: string; branch: string; dirty: boolean; root: string } | null;
  /** Every pending ask across the session, newest turn first. */
  pendingAsks: PendingAskView[];
  task: string;
  chips: ChipView[];
  criteria: string[];
  systemPrompt: string;
  templates: TemplateView[];
  preview: { tokens: number; omitted: number } | null;
  openTurns: { turnId: string; attempts: number; builtAt: string }[];
  transcript: TurnView[];
  rejection: RejectionView | null;
  flags: string[];
  handoffArmed: boolean;
}

export type HostMessage =
  | ChatState
  | { type: "clipboard"; text: string }
  | { type: "notice"; text: string; tone: "ok" | "warn" | "danger" }
  /** A pasted reply was accepted; the webview may clear the operator's paste buffer. */
  | { type: "accepted" };

export type WebviewCommand =
  | { type: "ready" }
  | { type: "send"; text: string }
  | { type: "accept"; raw: string }
  | { type: "readClipboard" }
  | { type: "attachFiles" }
  | { type: "editSkills" }
  | { type: "editTemplate" }
  | { type: "importSkill" }
  | { type: "setCriteria"; lines: string[] }
  | { type: "setSystemPrompt"; text: string }
  | { type: "removeChip"; value: string; kind: "source" | "skill" }
  | { type: "copyTurn"; turnId: string }
  | { type: "discardTurn"; turnId: string }
  | { type: "applyPatch" }
  | { type: "openDiff"; turnId: string }
  | { type: "grantAsk"; id: string }
  | { type: "grantAllAsks" }
  /** Grants a search ask as one locally derived coordinate the operator clicked. */
  | { type: "grantAskHit"; id: string; path: string; line: number }
  | { type: "searchAsk"; id: string }
  | { type: "denyAsk"; id: string }
  /** Removes every staged source selection; skills are managed by their own picker. */
  | { type: "clearContext" }
  | { type: "copyRejection" }
  | { type: "dismissRejection" }
  | { type: "newChat" }
  | { type: "pickSession" }
  | { type: "pickRepository" }
  | { type: "armHandoff"; on: boolean };

const COMMANDS = new Set<WebviewCommand["type"]>([
  "ready",
  "send",
  "accept",
  "readClipboard",
  "attachFiles",
  "editSkills",
  "editTemplate",
  "importSkill",
  "setCriteria",
  "setSystemPrompt",
  "removeChip",
  "copyTurn",
  "discardTurn",
  "applyPatch",
  "openDiff",
  "grantAsk",
  "grantAllAsks",
  "grantAskHit",
  "searchAsk",
  "denyAsk",
  "clearContext",
  "copyRejection",
  "dismissRejection",
  "newChat",
  "pickSession",
  "pickRepository",
  "armHandoff",
]);

export function isWebviewCommand(value: unknown): value is WebviewCommand {
  if (!value || typeof value !== "object") return false;
  const message = value as Record<string, unknown>;
  return typeof message.type === "string" && COMMANDS.has(message.type as WebviewCommand["type"]);
}
