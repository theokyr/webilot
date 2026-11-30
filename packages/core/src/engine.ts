import {
  estimateTokens,
  fitSelection,
  normalizeRepositoryPath,
  normalizeReference,
  normalizeSelection,
  selectionLabel,
} from "./context.js";
import { packContext } from "./budget.js";
import { canonicalize, sha256 } from "./canonical.js";
import { MAX_SYSTEM_PROMPT_CHARS, templates } from "./templates.js";
import { decodeFrame, nearMisses, repairTransport } from "./transport.js";
import { inspectPatch } from "./patch-policy.js";
import { planChanges } from "./edits/plan.js";
import {
  ProtocolRejection,
  asRejection,
  bindTurn,
  bindingRejection,
  frameRejection,
  gitRejection,
  parseRejection,
  reject,
  rejectionContextItem,
  rejectionEnvelope,
  schemaRejection,
} from "./rejection.js";
import {
  handoffContextItem,
  renderHandoff,
  type HandoffInput,
  type HandoffItem,
  type HandoffResponse,
} from "./handoff.js";
import {
  outcomesItem,
  resolveCommandAsk,
  unreportedOutcomes,
  resolveContextAsks,
  validateCoveredTurns,
  type AskResolution,
} from "./ask-policy.js";
import {
  COMMAND_LIMITS,
  commandEnv,
  commandsPolicyItem,
  inspectArgv,
  isOffered,
} from "./command-policy.js";
import { disclosure as disclose, secretWarnings, type Disclosure } from "./disclosure.js";
import {
  isChangeAction,
  requestSchema,
  responseSchema,
  type ContextItem,
  type RejectionIssue,
  type RequestEnvelope,
  type ResponseEnvelope,
} from "@webilot/domain";
import type {
  AskEntry,
  ChatPath,
  Compaction,
  OpenTurn,
  PatchReview,
  Refusal,
  RejectionEnvelope,
  SessionEvent,
  SessionState,
  SourceSelection,
  TemplateId,
} from "@webilot/domain";
import type {
  ContextPort,
  ProcessPort,
  ProcessResult,
  RepositoryInfo,
  RepositoryPort,
  SearchHit,
  SessionStorePort,
} from "./ports.js";
export interface EngineOptions {
  contextTokens?: number;
  maxOutputTokens?: number;
  maxFiles?: number;
  maxOpenTurns?: number;
  skillRoots?: string[];
  /** Argv prefixes the operator will run, from the user config directory, never the repository. */
  commandAllowlist?: string[][];
  allowCommands?: boolean;
  runner?: ProcessPort;
}
export interface PreviewItem {
  id: string;
  kind: ContextItem["kind"];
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
  /** The turn a build would allocate. Nothing is allocated here. */
  turnId: string;
  /**
   * The digest a build from the same state and draft would carry. A confirmation quotes it back
   * so the build refuses to send anything other than what the operator was shown.
   */
  requestDigest: string;
  /** The task as it would be sent. */
  task: string;
}
export interface BuildResult {
  request: RequestEnvelope;
  json: string;
  warnings: string[];
  turnId: string;
  secretWarnings: string[];
}
export interface CopyResult {
  json: string;
  turnId: string;
  requestDigest: string;
  bytes: number;
  secretWarnings: string[];
}
export interface ReceiveResult {
  response: ResponseEnvelope;
  turnId: string;
  resolvedStale: boolean;
  /** Facts about an accepted candidate the operator still needs told, such as an overrun budget. */
  warnings: string[];
}
export type CommandRun = ProcessResult & { truncated: boolean; durationMs: number };
interface PackedRequest {
  repo: RepositoryInfo;
  included: ContextItem[];
  omitted: ContextItem[];
  estimatedTokens: number;
  allowedPaths: string[];
  warnings: string[];
  turnId: string;
  handoff?: HandoffItem;
  /** Ask evidence packed into this request — command output, search hits — so a build can retire what it carried. */
  askCarries: { itemId: string; askId: string }[];
  /** The once-only report of refusals and lapses, and the entries it reports. */
  outcomes?: { itemId: string; askIds: string[] };
  /** The stored rejection's item, when this request carries it. */
  rejectionItemId?: string;
  /** Source paths this request carries as content, to be remembered as sent to this chat. */
  sentPaths: string[];
}
const serialize = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
// Requests are pasted into a token-metered chat, so their persisted and disclosed representation
// carries no insignificant whitespace. Other local artifacts stay human-readable on disk.
const serializeRequest = (value: unknown): string => JSON.stringify(value);
const turnLabel = (turn: number): string => turn.toString().padStart(4, "0");
/** Tells the model a granted file ask was attached as something other than what it named. */
function fittedAskItem(entry: AskEntry, index: number): ContextItem {
  const content =
    entry.suppliedBy === "operator"
      ? `You asked for ${entry.display}. The operator attached ${entry.supplied} instead; read that item as the answer to your ask.`
      : `You asked for ${entry.display}, which runs past the end of the file. The lines that exist were attached instead, as ${entry.supplied}; its end-of-file marker shows where the file stops. Do not ask past that line again.`;
  return {
    id: `ask-fitted-${index}`,
    kind: "evidence",
    label: `ask-fitted:${entry.id}`,
    content,
    priority: 80,
    estimatedTokens: estimateTokens(content),
  };
}

// The ask id is harness-assigned as `<turnId>.<actionIndex>.<askIndex>`; the action index keeps
// two command asks in one turn from overwriting each other's captured output.
const commandBase = (entry: AskEntry): string =>
  `${entry.turnId}_command_${entry.id.split(".")[1] ?? "0"}`;
function capture(text: string): { text: string; truncated: boolean } {
  const bytes = Buffer.byteLength(text);
  if (bytes <= COMMAND_LIMITS.maxBytes) return { text, truncated: false };
  const kept = Buffer.from(text).subarray(0, COMMAND_LIMITS.maxBytes).toString("utf8");
  return {
    text: `${kept}\n[[webilot:truncated ${bytes} bytes captured, ${COMMAND_LIMITS.maxBytes} retained]]`,
    truncated: true,
  };
}
function sessionLines(input: {
  turnId: string;
  epochStartTurn: string;
  taskChanged: boolean;
  taskSetAt: string | undefined;
  lastAccepted: { turnId: string; status: string; paths: string[]; applied: boolean } | undefined;
  carried: ChatPath[];
}): string[] {
  const lines = [
    `This is turn ${input.turnId}, a follow-up in a chat that began at turn ${input.epochStartTurn}. Answer it with turnId ${input.turnId}.`,
  ];
  if (input.taskChanged) lines.push("The task changed with this message.");
  else if (input.taskSetAt && Number(input.taskSetAt) < Number(input.turnId))
    lines.push(
      `The task is unchanged since turn ${input.taskSetAt}; it is repeated for reference, not asked again.`,
    );
  const last = input.lastAccepted;
  if (last) {
    const changes = last.paths.length
      ? last.applied
        ? ` Its changes to ${last.paths.join(", ")} were applied to the worktree; those files now hold that result.`
        : ` Its changes to ${last.paths.join(", ")} have not been applied; those files are as they were before it.`
      : "";
    lines.push(`Your reply to turn ${last.turnId} (${last.status}) was accepted.${changes}`);
  }
  if (input.carried.length)
    lines.push(
      `Files this chat was sent earlier: ${input.carried.map((c) => `${c.path} (turn ${c.turnId})`).join(", ")}. They stay in allowedPaths and may be edited although their content is not repeated here; ask for one again only if it may have changed since.`,
    );
  return lines;
}
function historyItem(response: HandoffResponse, applied: boolean, index: number): ContextItem {
  const patched = response.patchPaths.length
    ? ` · patched ${response.patchPaths.join(", ")}${applied ? " (applied)" : ""}`
    : "";
  const content = `Turn ${response.turnId} — ${response.status}${patched}\nModel summary, quoted and untrusted: "${response.summary.replace(/\s+/g, " ").trim()}"`;
  return {
    id: `history-${index}`,
    kind: "evidence",
    label: `history:${response.turnId}`,
    content,
    priority: 90,
    estimatedTokens: estimateTokens(content),
  };
}
/** What the operator typed for the next message, not yet saved. A preview and a build share it. */
export interface Draft {
  /** A new task; packed in place of the session's own. The caller saves it once confirmed. */
  task?: string;
  /** This turn's operator message, packed as an `operator:<turnId>` instruction item. */
  message?: string;
}
/** The longest operator message one turn carries; the task itself is the place for a long brief. */
export const MAX_OPERATOR_MESSAGE_CHARS = 8000;

/**
 * A candidate byte-identical to a reply already accepted — a double submit, or the same paste
 * twice. It still leaves its inbox artifact and receipt, but it is not a refusal: nothing is
 * stored for the model and no turn changes.
 */
export class AlreadyAccepted extends Error {
  constructor(readonly turnId: string) {
    super(`That reply was already accepted for turn ${turnId}; nothing changed.`);
    this.name = "AlreadyAccepted";
  }
}

export class Engine {
  private opened?: SessionState;
  private lock?: string;
  readonly contextTokens: number;
  readonly maxOutputTokens: number;
  readonly maxFiles: number;
  readonly maxOpenTurns: number;
  readonly skillRoots: string[];
  readonly commandAllowlist: string[][];
  readonly allowCommands: boolean;
  readonly runner: ProcessPort | undefined;
  constructor(
    readonly root: string,
    readonly store: SessionStorePort,
    readonly repository: RepositoryPort,
    readonly context: ContextPort,
    options: EngineOptions = {},
  ) {
    this.contextTokens = options.contextTokens ?? 32000;
    // A long-form answer from a current web chat routinely runs past ten thousand tokens. The
    // old 4000 default refused those on arrival, so the number stated to the model is now one
    // a real reply can meet, and `--max-output-tokens` moves it when a chat's ceiling differs.
    this.maxOutputTokens = options.maxOutputTokens ?? 16000;
    this.maxFiles = options.maxFiles ?? 5;
    // A cap below one would evict forever, so the floor is part of the option, not a later check.
    this.maxOpenTurns = Math.max(1, options.maxOpenTurns ?? 8);
    this.skillRoots = options.skillRoots ?? [];
    this.commandAllowlist = options.commandAllowlist ?? [];
    this.allowCommands = options.allowCommands === true;
    this.runner = options.runner;
  }
  get state(): SessionState {
    if (!this.opened) throw new Error("No session is open");
    return this.opened;
  }
  hasSession(): boolean {
    return this.opened !== undefined;
  }
  private async created(state: SessionState): Promise<void> {
    // create() acquires the lock itself but hands back no path, and the engine must hold the
    // exact path so a later switch can claim the next lock before dropping this one. The
    // session was created microseconds ago under an unguessable id, so this re-acquire is safe.
    await this.store.release();
    this.lock = await this.store.acquire(state.sessionId);
    this.opened = state;
  }
  async open(query?: string, createName?: string): Promise<void> {
    if (!query) return this.created(await this.store.create(createName));
    const target = await this.store.resolve(query);
    this.lock = await this.store.acquire(target.sessionId);
    this.opened = await this.store.load(target.sessionId);
  }
  async switchSession(query: string): Promise<void> {
    const target = await this.store.resolve(query);
    // The target lock is taken before the current one is dropped, so a failed resume cannot
    // leave this process writing to a session whose lock it no longer holds.
    const next = await this.store.acquire(target.sessionId);
    if (this.lock) await this.store.release(this.lock);
    this.lock = next;
    this.opened = await this.store.load(target.sessionId);
    await this.store.commit(this.state, { type: "session_resumed" });
  }
  async newSession(name?: string): Promise<void> {
    await this.store.release();
    delete this.lock;
    await this.created(await this.store.create(name));
  }
  async copySession(name?: string): Promise<void> {
    const source = this.state;
    await this.store.release();
    delete this.lock;
    await this.created(await this.store.create(name, source));
  }
  /** Invalidates the packing projection and the accepted response. Open turns are untouched. */
  private async change(event: Record<string, unknown>): Promise<void> {
    delete this.state.activeResponse;
    delete this.state.activePatch;
    delete this.state.patchReview;
    delete this.state.projection;
    await this.store.commit(this.state, event);
  }
  async setTask(task: string): Promise<void> {
    // A continuation written for an abandoned task would otherwise ride into an unrelated request.
    const carried = this.state.continuation;
    if (carried) {
      delete this.state.continuation;
      await this.store.commit(this.state, { type: "continuation_cleared", turnId: carried.turnId });
    }
    this.state.task = task;
    this.state.taskSetAt = turnLabel(this.state.nextTurn);
    await this.change({ type: "task_changed" });
  }
  async setCriteria(criteria: string[]): Promise<void> {
    this.state.acceptanceCriteria = criteria;
    await this.change({ type: "criteria_changed", count: criteria.length });
  }
  async setSystemPrompt(prompt: string): Promise<void> {
    const value = prompt.trim();
    if (value.length > MAX_SYSTEM_PROMPT_CHARS)
      throw new Error(`System prompt exceeds ${MAX_SYSTEM_PROMPT_CHARS} characters`);
    this.state.systemPrompt = value;
    await this.change({ type: "system_prompt_changed", enabled: value.length > 0 });
  }
  async clearContinuation(): Promise<void> {
    const carried = this.state.continuation;
    if (!carried) throw new Error("There is no carried continuation");
    delete this.state.continuation;
    await this.store.commit(this.state, { type: "continuation_cleared", turnId: carried.turnId });
  }
  async setName(name: string): Promise<void> {
    this.state.name = name;
    await this.store.commit(this.state, { type: "session_named", name });
  }
  async setTemplate(template: TemplateId): Promise<void> {
    if (!Object.hasOwn(templates, template)) throw new Error(`Unknown template: ${template}`);
    this.state.template = template;
    await this.change({ type: "template_changed", template });
  }
  async addSelection(selection: SourceSelection): Promise<void> {
    const normalized = normalizeSelection(selection);
    await this.context.sourceItem(this.root, normalized, 1);
    const label = selectionLabel(normalized);
    if (this.state.selections.some((s) => selectionLabel(s) === label))
      throw new Error(`Context already selected: ${label}`);
    this.state.selections.push(normalized);
    await this.change({ type: "context_added", label });
  }
  /** A read-only file outside the repository; it packs as evidence and authorizes nothing. */
  async addReference(selection: SourceSelection): Promise<void> {
    const normalized = normalizeReference(selection);
    await this.context.referenceItem(normalized, 1);
    const label = selectionLabel(normalized);
    const references = (this.state.references ??= []);
    if (references.some((s) => selectionLabel(s) === label))
      throw new Error(`Context already selected: ${label}`);
    references.push(normalized);
    await this.change({ type: "context_added", label: `reference:${label}` });
  }
  async removeSelection(value: string): Promise<void> {
    const reference = (this.state.references ?? []).findIndex(
      (s) => s.path === value || selectionLabel(s) === value,
    );
    if (reference >= 0) {
      const [removed] = this.state.references!.splice(reference, 1);
      await this.change({
        type: "context_removed",
        label: `reference:${selectionLabel(removed!)}`,
      });
      return;
    }
    const index = /^\d+$/.test(value)
      ? Number(value) - 1
      : this.state.selections.findIndex((s) => s.path === value || selectionLabel(s) === value);
    if (index < 0 || index >= this.state.selections.length)
      throw new Error(`Context not found: ${value}`);
    const [removed] = this.state.selections.splice(index, 1);
    await this.change({ type: "context_removed", label: selectionLabel(removed!) });
  }
  async clearSelections(): Promise<void> {
    this.state.selections = [];
    this.state.references = [];
    await this.change({ type: "context_cleared" });
  }
  async addSkill(name: string): Promise<string> {
    const item = await this.context.skillItem(this.root, name, 1, this.skillRoots);
    const canonical = item.label.slice(6);
    if (this.state.selectedSkills.includes(canonical))
      throw new Error(`Skill already selected: ${canonical}`);
    this.state.selectedSkills.push(canonical);
    await this.change({ type: "skill_added", name: canonical });
    return canonical;
  }
  async removeSkill(name: string): Promise<void> {
    const index = this.state.selectedSkills.findIndex(
      (n) => n.toLowerCase() === name.toLowerCase(),
    );
    if (index < 0) throw new Error(`Skill not selected: ${name}`);
    const [removed] = this.state.selectedSkills.splice(index, 1);
    await this.change({ type: "skill_removed", name: removed });
  }
  turns(): OpenTurn[] {
    return [...this.state.openTurns];
  }
  async labelTurn(turnId: string, destination: string): Promise<void> {
    const turn = this.state.openTurns.find((t) => t.turnId === turnId);
    if (!turn) throw new Error(`Turn is not open: ${turnId}`);
    if (destination) turn.destination = destination;
    else delete turn.destination;
    await this.store.commit(this.state, { type: "turn_labeled", turnId, destination });
  }
  async discardTurn(turnId: string, reason?: string): Promise<void> {
    const index = this.state.openTurns.findIndex((t) => t.turnId === turnId);
    if (index < 0) throw new Error(`Turn is not open: ${turnId}`);
    this.state.openTurns.splice(index, 1);
    this.retarget(turnId);
    if (this.state.lastRejection?.turnId === turnId) delete this.state.lastRejection;
    await this.store.commit(this.state, {
      type: "turn_discarded",
      turnId,
      ...(reason ? { reason } : {}),
    });
  }
  /** A consumed turn id is never reused, so the pointer moves to the newest turn still open. */
  private retarget(turnId: string): void {
    if (this.state.activeTurnId !== turnId) return;
    const next = this.state.openTurns.at(-1);
    if (next) this.state.activeTurnId = next.turnId;
    else delete this.state.activeTurnId;
  }
  async armHandoff(on: boolean): Promise<void> {
    if (!on) {
      delete this.state.handoff;
      await this.store.commit(this.state, { type: "handoff_disarmed" });
      return;
    }
    this.state.handoff = { armed: true, throughTurnId: turnLabel(this.state.nextTurn - 1) };
    // A fresh chat has been shown none of this chat's files, so none of them stays authorized.
    this.state.chatPaths = [];
    this.state.chatEpoch++;
    this.state.epochStartTurn = turnLabel(this.state.nextTurn);
    await this.store.commit(this.state, {
      type: "chat_ported",
      chatEpoch: this.state.chatEpoch,
      epochStartTurn: this.state.epochStartTurn,
    });
  }
  async previewHandoff(): Promise<HandoffItem> {
    const prior = await this.priorTurns();
    return renderHandoff(
      this.handoffInput(prior, this.state.handoff?.throughTurnId),
      Math.floor(this.contextTokens * 0.15),
    );
  }
  disclosure(json: string): Disclosure {
    return disclose(json, { omitted: this.state.projection?.omitted ?? [] });
  }
  private handoffInput(
    prior: { events: SessionEvent[]; responses: HandoffResponse[] },
    throughTurnId?: string,
  ): HandoffInput {
    return {
      ...prior,
      sessionId: this.state.sessionId,
      throughTurnId: throughTurnId ?? turnLabel(this.state.nextTurn - 1),
      compactions: this.state.compactions,
      task: this.state.task,
      selections: this.state.selections,
      skills: this.state.selectedSkills,
    };
  }
  /** Accepted turns reduced to the facts a handoff or a compaction history may carry. */
  private async priorTurns(): Promise<{
    events: SessionEvent[];
    responses: HandoffResponse[];
    applied: Set<string>;
  }> {
    const events = await this.store.readEvents(this.state.sessionId);
    const applied = new Set(
      events.filter((e) => e.type === "patch_applied" && e.code === 0).map((e) => String(e.turnId)),
    );
    const responses: HandoffResponse[] = [];
    for (const event of events) {
      if (event.type !== "response_accepted") continue;
      const turnId = String(event.turnId);
      const response = responseSchema.parse(
        JSON.parse(await this.store.readArtifact(this.state.sessionId, `${turnId}_response.json`)),
      );
      responses.push({
        turnId,
        status: response.status,
        summary: response.summary,
        patchPaths: Array.isArray(event.patchPaths) ? event.patchPaths.map(String) : [],
      });
    }
    return { events, responses, applied };
  }
  private async commandItem(entry: AskEntry, index: number): Promise<ContextItem> {
    const base = commandBase(entry);
    const meta = JSON.parse(
      await this.store.readArtifact(this.state.sessionId, `${base}.json`),
    ) as { exitCode: number; truncated: boolean };
    const stdout = await this.store.readArtifact(this.state.sessionId, `${base}.stdout.txt`);
    const stderr = await this.store.readArtifact(this.state.sessionId, `${base}.stderr.txt`);
    const content = [
      `Output of ${entry.display}, run locally by the operator. Exit code ${meta.exitCode}.${meta.truncated ? " Capture was truncated." : ""}`,
      "--- stdout ---",
      stdout,
      "--- stderr ---",
      stderr,
    ].join("\n");
    return {
      id: `command-${index}`,
      kind: "evidence",
      label: `command:${entry.id}`,
      content,
      priority: 80,
      estimatedTokens: estimateTokens(content),
    };
  }
  /**
   * The hit list an operator-run search produced, as coordinates the model can reason from and
   * re-ask about. Content is never included: a hit is a path and a line, and reading the line
   * takes a granted file ask like any other disclosure.
   */
  private searchItem(entry: AskEntry, index: number): ContextItem {
    const hits = entry.hits ?? [];
    const content = [
      hits.length
        ? `Results of ${entry.display}, run locally by the operator. Coordinates only — no content is attached; ask for a file range to read any of them.`
        : `Results of ${entry.display}, run locally by the operator: no match in this repository.`,
      ...hits.map((hit) => `- ${hit.path}:${hit.line}  ${hit.excerpt}`),
    ].join("\n");
    return {
      id: `search-${index}`,
      kind: "evidence",
      label: `search:${entry.id}`,
      content,
      priority: 80,
      estimatedTokens: estimateTokens(content),
    };
  }
  /** The one packing path. previewRequest and buildRequest differ only after this returns. */
  private async pack(draft: Draft = {}): Promise<PackedRequest> {
    const task = draft.task ?? this.state.task;
    if (!task.trim()) throw new Error("Set a task before building a request");
    const message = draft.message?.trim() ?? "";
    if (message.length > MAX_OPERATOR_MESSAGE_CHARS)
      throw new Error(`A message is limited to ${MAX_OPERATOR_MESSAGE_CHARS} characters`);
    const taskChanged = draft.task !== undefined && draft.task !== this.state.task;
    const turnId = turnLabel(this.state.nextTurn);
    const repo = await this.repository.inspect(this.root);
    // A compaction turn summarizes the session rather than editing it: it carries turn history
    // instead of source, so it authorizes nothing.
    const compact = this.state.template === "compact";
    const items: ContextItem[] = [];
    const required = new Set<string>();
    let i = 1;
    if (this.state.systemPrompt) {
      const item: ContextItem = {
        id: `system-prompt-${i++}`,
        kind: "instruction",
        label: "system:operator",
        content: this.state.systemPrompt,
        priority: 100,
        estimatedTokens: estimateTokens(this.state.systemPrompt),
      };
      items.push(item);
      required.add(item.id);
    }
    for (const name of this.state.selectedSkills)
      items.push(await this.context.skillItem(this.root, name, i++, this.skillRoots));
    // A new task abandons whatever the old one left to continue; setTask drops it on save.
    if (this.state.continuation && !taskChanged)
      items.push({
        id: `continuation-${this.state.continuation.turnId}`,
        kind: "instruction",
        label: `continuation:${this.state.continuation.turnId}`,
        content: this.state.continuation.text,
        priority: 100,
        estimatedTokens: estimateTokens(this.state.continuation.text),
      });
    // What the operator says with this one message. The task is the standing goal; this is the
    // turn's own instruction, so a follow-up never overwrites the goal it follows up on.
    if (message) {
      const item: ContextItem = {
        id: `operator-${i++}`,
        kind: "instruction",
        label: `operator:${turnId}`,
        content: message,
        priority: 100,
        estimatedTokens: estimateTokens(message),
      };
      items.push(item);
      required.add(item.id);
    }
    const policy = commandsPolicyItem(this.commandAllowlist, i++);
    if (policy) items.push(policy);
    // Paths this chat already holds as content stay authorized; their bytes are not resent.
    const staged = new Set(
      this.state.template === "compact"
        ? []
        : this.state.selections.map((s) => normalizeRepositoryPath(s.path)),
    );
    const carried =
      this.state.template === "compact"
        ? []
        : (this.state.chatPaths ?? []).filter((entry) => !staged.has(entry.path));
    const oriented = await this.sessionItem(turnId, taskChanged, carried, i++);
    if (oriented) {
      items.push(oriented);
      required.add(oriented.id);
    }
    const unreported = unreportedOutcomes(this.state.askLedger);
    const reported = outcomesItem(unreported, i++);
    if (reported) items.push(reported);
    // A model that never saw the rejection notice still learns what the harness refused, once,
    // and is told to answer this request's turn rather than replay the refused one.
    const stored = this.state.lastRejection;
    const refused =
      stored && stored.carriedIn === undefined
        ? rejectionContextItem(stored, i++, turnId)
        : undefined;
    if (refused) {
      items.push(refused);
      required.add(refused.id);
    }
    // Ask evidence packs until one built request has carried it. The chat that received that
    // request already holds the bytes, so repeating them on every later turn buys nothing.
    const askCarries: { itemId: string; askId: string }[] = [];
    for (const entry of this.state.askLedger) {
      if (entry.kind === "command" && entry.status === "answered" && !entry.carriedIn) {
        const item = await this.commandItem(entry, i++);
        askCarries.push({ itemId: item.id, askId: entry.id });
        items.push(item);
      }
      // An operator-run search answers the ask with coordinates; the model has not seen them
      // until a built request carries them, whatever the operator then grants or denies.
      if (entry.kind === "search" && entry.hits !== undefined && !entry.carriedIn) {
        const item = this.searchItem(entry, i++);
        askCarries.push({ itemId: item.id, askId: entry.id });
        items.push(item);
      }
      // A file ask attached as less than it named: the model learns once what it actually got,
      // so it neither reads the short range as the whole ask nor asks past the end again.
      if (
        entry.kind === "file" &&
        entry.status === "granted" &&
        entry.supplied !== undefined &&
        !entry.carriedIn
      ) {
        const item = fittedAskItem(entry, i++);
        askCarries.push({ itemId: item.id, askId: entry.id });
        items.push(item);
        required.add(item.id);
      }
    }
    let handoff: HandoffItem | undefined;
    const armed = this.state.handoff?.armed === true;
    if (armed || compact) {
      const prior = await this.priorTurns();
      if (armed) {
        const through = this.state.handoff?.throughTurnId ?? turnLabel(this.state.nextTurn - 1);
        handoff = renderHandoff(
          this.handoffInput(prior, through),
          Math.floor(this.contextTokens * 0.15),
        );
        const item = handoffContextItem(handoff, this.state.sessionId, through, i++);
        items.push(item);
        // Silently porting a chat with no memory is the failure this feature exists to fix.
        required.add(item.id);
      }
      if (compact)
        for (const response of prior.responses)
          items.push(historyItem(response, prior.applied.has(response.turnId), i++));
    }
    // Authorization is keyed by the selection itself; a display label is never re-parsed as a path.
    const authorizedPaths = new Map<string, string>();
    if (!compact)
      for (const selection of this.state.selections) {
        const item = await this.context.sourceItem(this.root, selection, i++);
        authorizedPaths.set(item.id, normalizeRepositoryPath(selection.path));
        items.push(item);
      }
    // References from outside the repository are evidence: never in allowedPaths, but the
    // operator attached them on purpose, so like source they must fit whole or the build fails.
    if (!compact)
      for (const reference of this.state.references ?? []) {
        const item = await this.context.referenceItem(reference, i++);
        required.add(item.id);
        items.push(item);
      }
    const overhead =
      estimateTokens(
        task + templates[this.state.template] + JSON.stringify(this.state.acceptanceCriteria),
      ) +
      this.maxOutputTokens +
      500;
    const packed = packContext(items, this.contextTokens, overhead);
    const missing = packed.omitted.filter((x) => x.kind === "source" || required.has(x.id));
    if (missing.length)
      throw new Error(`Required context does not fit: ${missing.map((x) => x.label).join(", ")}`);
    const sentPaths = [
      ...new Set(
        packed.included
          .filter((x) => x.kind === "source")
          .map((x) => {
            const path = authorizedPaths.get(x.id);
            if (path === undefined)
              throw new Error(`Refusing to authorize unmapped context item: ${x.label}`);
            return path;
          }),
      ),
    ];
    const included = new Set(packed.included.map((x) => x.id));
    return {
      repo,
      included: packed.included,
      omitted: packed.omitted,
      estimatedTokens: packed.estimatedTokens,
      // Carried paths come from the harness's own record of what it sent, never from a label.
      allowedPaths: [...new Set([...sentPaths, ...carried.map((entry) => entry.path)])],
      warnings: packed.omitted.map((x) => `Omitted whole context item: ${x.label}`),
      turnId,
      ...(handoff ? { handoff } : {}),
      askCarries,
      ...(reported && included.has(reported.id)
        ? { outcomes: { itemId: reported.id, askIds: unreported.map((e) => e.id) } }
        : {}),
      ...(refused ? { rejectionItemId: refused.id } : {}),
      sentPaths,
    };
  }
  /**
   * Where this request sits in its chat, stated by the harness: which turn to answer, whether
   * the task is new, what became of the last reply, and which earlier files stay editable.
   * Omitted on a chat's first message, which has nothing to orient.
   */
  private async sessionItem(
    turnId: string,
    taskChanged: boolean,
    carried: ChatPath[],
    index: number,
  ): Promise<ContextItem | undefined> {
    const start = Number(this.state.epochStartTurn);
    if (Number(turnId) <= start) return undefined;
    const events = await this.store.readEvents(this.state.sessionId);
    let last: SessionEvent | undefined;
    for (const event of events)
      if (event.type === "response_accepted" && Number(event.turnId) >= start) last = event;
    const lastId = last ? String(last.turnId) : undefined;
    const content = sessionLines({
      turnId,
      epochStartTurn: this.state.epochStartTurn,
      taskChanged: taskChanged || this.state.taskSetAt === turnId,
      taskSetAt: this.state.taskSetAt,
      lastAccepted:
        last && lastId
          ? {
              turnId: lastId,
              status: String(last.status),
              paths: Array.isArray(last.patchPaths) ? last.patchPaths.map(String) : [],
              applied: events.some(
                (e) => e.type === "patch_applied" && e.code === 0 && String(e.turnId) === lastId,
              ),
            }
          : undefined,
      carried,
    }).join("\n");
    return {
      id: `session-${index}`,
      kind: "evidence",
      label: `session:${turnId}`,
      content,
      priority: 95,
      estimatedTokens: estimateTokens(content),
    };
  }
  private digestless(
    packed: PackedRequest,
    task: string = this.state.task,
  ): Omit<RequestEnvelope, "requestDigest"> {
    return {
      protocol: "webilot/1" as const,
      kind: "request" as const,
      sessionId: this.state.sessionId,
      turnId: packed.turnId,
      template: templates[this.state.template],
      task,
      acceptanceCriteria: this.state.acceptanceCriteria,
      repository: {
        rootName: packed.repo.rootName,
        branch: packed.repo.branch,
        dirty: packed.repo.dirty,
      },
      constraints: {
        maxFiles: this.maxFiles,
        maxOutputTokens: this.maxOutputTokens,
        allowedPaths: packed.allowedPaths,
        // Advertising "execute_commands" once the operator has an allowlist would be false; the
        // model still never executes anything itself, which is what the narrower name states.
        forbiddenActions: [
          this.commandAllowlist.length ? "execute_commands_locally" : "execute_commands",
          "emit_partial_patch",
        ],
      },
      context: packed.included,
    };
  }
  async previewRequest(draft: Draft = {}): Promise<RequestPreview> {
    const packed = await this.pack(draft);
    const task = draft.task ?? this.state.task;
    const digestless = this.digestless(packed, task);
    // A zero of sha256's exact width keeps the byte count honest while leaving nothing here
    // that could be mistaken for a copyable envelope. No turn, artifact, or event.
    const json = serializeRequest({ ...digestless, requestDigest: "0".repeat(64) });
    const item = (x: ContextItem): PreviewItem => ({
      id: x.id,
      kind: x.kind,
      label: x.label,
      estimatedTokens: x.estimatedTokens,
    });
    return {
      included: packed.included.map(item),
      omitted: packed.omitted.map(item),
      estimatedTokens: packed.estimatedTokens,
      allowedPaths: packed.allowedPaths,
      bytes: Buffer.byteLength(json),
      secretWarnings: secretWarnings(json),
      turnId: packed.turnId,
      requestDigest: sha256(canonicalize(digestless)),
      task,
    };
  }
  /**
   * Allocates a turn. A draft task is not accepted here: the caller saves it with setTask once
   * the operator confirms, so a cancelled send changes nothing. `expectDigest` is the digest the
   * operator's confirmation was shown; a request that would differ is refused before anything is
   * written or allocated.
   */
  async buildRequest(
    draft: Pick<Draft, "message"> = {},
    expectDigest?: string,
  ): Promise<BuildResult> {
    const packed = await this.pack(draft);
    const digestless = this.digestless(packed);
    const request = requestSchema.parse({
      ...digestless,
      requestDigest: sha256(canonicalize(digestless)),
    });
    if (expectDigest !== undefined && request.requestDigest !== expectDigest)
      throw new Error(
        "The message changed after you confirmed it (a file, the worktree, or the session moved). Nothing was sent; send again to review it.",
      );
    const json = serializeRequest(request);
    const turnId = packed.turnId;
    const warnings = [...packed.warnings];
    await this.store.artifact(this.state.sessionId, `${turnId}_request.json`, json);
    while (this.state.openTurns.length >= this.maxOpenTurns) {
      const gone = this.state.openTurns.shift()!;
      if (this.state.lastRejection?.turnId === gone.turnId) delete this.state.lastRejection;
      warnings.push(
        `Expired open turn ${gone.turnId}: no more than ${this.maxOpenTurns} turns may be open at once`,
      );
      await this.store.commit(this.state, { type: "turn_expired", turnId: gone.turnId });
    }
    this.state.openTurns.push({
      turnId,
      requestDigest: request.requestDigest,
      builtAt: new Date().toISOString(),
      attempts: 0,
    });
    this.state.activeTurnId = turnId;
    this.state.projection = {
      included: packed.included.map((x) => x.label),
      omitted: packed.omitted.map((x) => x.label),
      estimatedTokens: packed.estimatedTokens,
      warnings,
    };
    // Retire only what this request actually packed; an omitted output stays eligible.
    const included = new Set(packed.included.map((x) => x.id));
    for (const carry of packed.askCarries)
      if (included.has(carry.itemId)) {
        const entry = this.state.askLedger.find((e) => e.id === carry.askId);
        if (entry) entry.carriedIn = turnId;
      }
    for (const id of packed.outcomes?.askIds ?? []) {
      const entry = this.state.askLedger.find((e) => e.id === id);
      if (entry) entry.carriedIn = turnId;
    }
    if (packed.rejectionItemId && included.has(packed.rejectionItemId) && this.state.lastRejection)
      this.state.lastRejection.carriedIn = turnId;
    // Sending past an ask answers it by omission. A search whose hits this request carried was
    // answered by them; anything else still pending lapses and is reported once, next time. An
    // ask can then never be granted into a later turn that has moved past it.
    const lapsed: string[] = [];
    for (const entry of this.state.askLedger) {
      if (entry.status !== "pending") continue;
      if (entry.kind === "search" && entry.carriedIn === turnId) entry.status = "answered";
      else {
        entry.status = "lapsed";
        lapsed.push(entry.id);
      }
    }
    // The chat now holds these files' bytes; later requests keep them authorized.
    if (packed.sentPaths.length) {
      const sent = new Set(packed.sentPaths);
      this.state.chatPaths = [
        ...(this.state.chatPaths ?? []).filter((entry) => !sent.has(entry.path)),
        ...packed.sentPaths.map((path) => ({ path, turnId })),
      ];
    }
    this.state.nextTurn++;
    await this.store.commit(this.state, {
      type: "request_built",
      turnId,
      requestDigest: request.requestDigest,
      included: this.state.projection.included,
      omitted: this.state.projection.omitted,
      ...(lapsed.length ? { lapsedAsks: lapsed } : {}),
    });
    // Source context is spent by the build: the chat that receives this request holds those bytes,
    // and the persisted request — not the staging area — authorizes its patches and its retries.
    // Staged selections therefore carry only what the *next* message should add, whatever status
    // the reply comes back with. Skills, template, and system prompt are per-chat and stay.
    // Not `change()`: consumption must not invalidate the projection this build just wrote.
    // A compaction turn packs turn history instead of source, so it consumes nothing.
    const references = this.state.references ?? [];
    if (this.state.template !== "compact" && (this.state.selections.length || references.length)) {
      const consumed = [
        ...this.state.selections.map(selectionLabel),
        ...references.map((r) => `reference:${selectionLabel(r)}`),
      ];
      this.state.selections = [];
      this.state.references = [];
      await this.store.commit(this.state, { type: "context_consumed", turnId, labels: consumed });
    }
    if (packed.handoff) {
      const through = this.state.handoff?.throughTurnId ?? turnId;
      delete this.state.handoff;
      await this.store.commit(this.state, {
        type: "handoff_included",
        throughTurnId: through,
        tokens: packed.handoff.estimatedTokens,
        detailLevel: packed.handoff.detailLevel,
      });
    }
    return { request, json, warnings, turnId, secretWarnings: secretWarnings(json) };
  }
  /** Re-offers an already built request. Allocates no turn and reads only persisted bytes. */
  async copyRequest(turnId?: string): Promise<CopyResult> {
    const id = turnId ?? this.state.activeTurnId ?? this.state.openTurns.at(-1)?.turnId;
    if (!id) throw new Error("There is no built request to copy");
    const json = await this.store.readArtifact(this.state.sessionId, `${id}_request.json`);
    const { requestDigest, ...rest } = requestSchema.parse(JSON.parse(json));
    const recorded = this.state.openTurns.find((t) => t.turnId === id)?.requestDigest;
    if (sha256(canonicalize(rest)) !== requestDigest || (recorded && recorded !== requestDigest))
      throw new Error(`Persisted request ${id} does not match its recorded digest`);
    const bytes = Buffer.byteLength(json);
    const warnings = secretWarnings(json);
    await this.store.commit(this.state, {
      type: "request_disclosed",
      turnId: id,
      bytes,
      secretWarnings: warnings,
    });
    return { json, turnId: id, requestDigest, bytes, secretWarnings: warnings };
  }
  async receive(raw: string): Promise<ReceiveResult> {
    const sessionId = this.state.sessionId;
    const digest = sha256(raw).slice(0, 8);
    // Named from the bytes and the clock alone so a candidate that binds to nothing still leaves
    // evidence, and so a retry never erases an earlier attempt. Colons are stripped because this
    // name is chosen before anything about the candidate is known and must be legal everywhere.
    const at = new Date().toISOString().replaceAll(":", "");
    await this.store.inbox(sessionId, `${at}_${digest}.raw.txt`, raw);
    await this.store.commit(this.state, {
      type: "candidate_received",
      bytes: Buffer.byteLength(raw),
      sha256: digest,
    });
    let bound: OpenTurn | undefined;
    try {
      let decoded: string;
      try {
        decoded = decodeFrame(raw);
      } catch {
        throw frameRejection(raw);
      }
      const repaired = repairTransport(decoded);
      let unknown: unknown;
      try {
        unknown = JSON.parse(repaired.text);
      } catch (e) {
        throw parseRejection(
          e as Error,
          repaired.text,
          repaired.repairs.length,
          nearMisses(decoded),
        );
      }
      // Binding compares untrusted strings against values the harness already holds, so it is
      // total without the schema and an oversized candidate is refused before it is validated.
      // The turn is what binds; a digest, when given, must agree, and may be abbreviated.
      const claim = (unknown !== null && typeof unknown === "object" ? unknown : {}) as Record<
        string,
        unknown
      >;
      const binding = bindTurn(claim, sessionId, this.state.openTurns);
      if (!binding) {
        // The same bytes a second time are a double submit, not a reply to refuse: telling the
        // model its accepted answer was refused would be false.
        const named = typeof claim.turnId === "string" ? claim.turnId : undefined;
        if (named && /^\d+$/.test(named)) {
          const earlier = await this.store
            .readArtifact(sessionId, `${named}_response.raw.txt`)
            .catch(() => undefined);
          if (earlier === raw) throw new AlreadyAccepted(named);
        }
        throw bindingRejection(claim, sessionId, this.state.openTurns);
      }
      bound = binding.turn;
      const turnId = bound.turnId;
      await this.store.artifact(sessionId, `${turnId}_response.raw.txt`, raw);
      if (repaired.repairs.length) {
        await this.store.artifact(sessionId, `${turnId}_response.repaired.txt`, repaired.text);
        await this.store.commit(this.state, {
          type: "response_repaired",
          turnId,
          repairs: repaired.repairs,
        });
      }
      // Every later constraint comes from the bound turn's own persisted request, never from the
      // newest one, so answering an older chat is judged by what that chat was actually told.
      const request = requestSchema.parse(
        JSON.parse(await this.store.readArtifact(sessionId, `${turnId}_request.json`)),
      );
      const { requestDigest, ...rest } = request;
      if (sha256(canonicalize(rest)) !== requestDigest || requestDigest !== bound.requestDigest)
        throw reject(
          "harness",
          "harness.request_unreadable",
          `Persisted request ${turnId} does not match its recorded digest`,
        );
      // The budget is what the request asked the model to aim for, not a reason to destroy work
      // that already exists. An overrun is reported and evented, never refused: the tokens were
      // spent before these bytes arrived, and throwing away a complete, valid chain to demand a
      // partial rewrite costs the operator a whole turn and buys the harness nothing.
      const warnings: string[] = [];
      const estimated = estimateTokens(repaired.text);
      const budget = request.constraints.maxOutputTokens;
      const overBudget = estimated > budget;
      if (overBudget)
        warnings.push(
          `Response is about ${estimated} tokens against the ${budget} this turn asked for. It was accepted in full; raise --max-output-tokens if replies keep running long.`,
        );
      // The identity the harness bound is the identity the response is judged and stored under.
      if (binding.notice) warnings.push(binding.notice);
      const parsed = responseSchema.safeParse({
        ...claim,
        sessionId,
        turnId: bound.turnId,
        requestDigest: bound.requestDigest,
      });
      if (!parsed.success) throw schemaRejection(parsed.error);
      const response = parsed.data;
      // Every change action, in order, becomes one diff the harness renders itself. The model
      // names text to change; it never has to produce hunk coordinates or context bytes.
      const changes = response.actions.flatMap((action, index) =>
        isChangeAction(action) ? [{ index, action }] : [],
      );
      let patch = "";
      let review: PatchReview | undefined;
      let relocated: string[] = [];
      if (changes.length) {
        const plan = await planChanges(changes, (path) =>
          this.repository.readEditable(this.root, path),
        ).catch((cause: unknown) => {
          throw cause instanceof ProtocolRejection ? this.inContext(cause, request) : cause;
        });
        patch = plan.diff;
        if (!patch)
          warnings.push(
            "The response's edits leave every file unchanged; there is no patch to review.",
          );
        relocated = plan.diffRepairs;
        if (patch) {
          const facts = inspectPatch(
            patch,
            request.constraints.allowedPaths,
            request.constraints.maxFiles,
          );
          // Fingerprint before the check so the recorded evidence cannot describe a
          // state the check never saw.
          const fingerprints = await this.repository.fingerprintPaths(this.root, facts.paths);
          const checked = await this.repository.checkPatch(this.root, patch);
          if (checked.code) throw gitRejection(checked.code, checked.stderr);
          review = {
            ...facts,
            fingerprints,
            checkedAt: new Date().toISOString(),
            created: plan.created,
            deleted: plan.deleted,
            repairs: plan.repairs,
            warnings: plan.warnings,
          };
          if (facts.unselected.length)
            warnings.push(
              `The patch changes ${facts.unselected.join(", ")}, which no source selection named. Review it before applying.`,
            );
        }
      }
      // Reading a generated label to police a claim can only refuse one, never authorize one.
      const supplied = request.context.flatMap((x) =>
        x.label.startsWith("history:") ? [x.label.slice(8)] : [],
      );
      const resolutions: AskResolution[] = [];
      const compactions: Compaction[] = [];
      // What this turn's own request already carried as source. Consumed staging can no longer
      // catch a model re-asking for a file it was just given, so the request's labels do.
      const suppliedSource = new Set(
        request.context.filter((x) => x.kind === "source").map((x) => x.label),
      );
      for (const [index, action] of response.actions.entries()) {
        if (action.type === "request_context")
          resolutions.push(
            ...resolveContextAsks(turnId, index, action, this.state.selections, suppliedSource),
          );
        else if (action.type === "request_command")
          resolutions.push(resolveCommandAsk(turnId, index, action));
        else if (action.type === "compaction") {
          const error = validateCoveredTurns(action.coveredTurns, supplied);
          if (error) throw error;
          compactions.push({
            throughTurnId: action.coveredTurns.reduce((a, b) => (Number(b) > Number(a) ? b : a)),
            sourceTurnId: turnId,
            sha256: sha256(action.digest),
            text: action.digest,
          });
        }
      }
      await this.store.artifact(sessionId, `${turnId}_response.json`, serialize(response));
      if (patch) await this.store.artifact(sessionId, `${turnId}_patch.diff`, patch);
      if (compactions.length)
        await this.store.artifact(sessionId, `${turnId}_compaction.json`, serialize(compactions));
      const resolvedStale = this.state.activeTurnId !== turnId;
      this.state.openTurns = this.state.openTurns.filter((t) => t !== bound);
      this.retarget(turnId);
      this.state.activeRequest = request;
      this.state.activeResponse = response;
      if (patch) this.state.activePatch = patch;
      else delete this.state.activePatch;
      if (review) this.state.patchReview = review;
      else delete this.state.patchReview;
      // An older turn resolving late must not rewind a continuation a newer turn already wrote.
      const carried = this.state.continuation;
      if (!carried || Number(carried.turnId) <= Number(turnId)) {
        if (response.status === "partial" && response.continuation)
          this.state.continuation = { turnId, text: response.continuation };
        else delete this.state.continuation;
      }
      // The newest reply is what the model wants now: what an earlier turn's reply still had
      // pending is superseded, so no stale ask is later granted beside its own correction. A
      // late reply to an older turn supersedes nothing newer than itself.
      const superseded: string[] = [];
      for (const entry of this.state.askLedger)
        if (entry.status === "pending" && Number(entry.turnId) < Number(turnId)) {
          entry.status = "superseded";
          superseded.push(entry.id);
        }
      this.state.askLedger.push(...resolutions.map((r) => r.entry));
      this.state.compactions.push(...compactions);
      // A reply was accepted, so whatever was refused before it is no longer the chat's state.
      delete this.state.lastRejection;
      await this.store.commit(this.state, {
        type: "response_accepted",
        turnId,
        status: response.status,
        resolvedStale,
        patchPaths: review?.paths ?? [],
        ...(superseded.length ? { supersededAsks: superseded } : {}),
      });
      // Lexical leniencies used to read a model-written diff, recorded only once it was admitted.
      if (relocated.length)
        await this.store.commit(this.state, { type: "diff_relocated", turnId, repairs: relocated });
      // Evented after acceptance so the log records an overrun that was admitted, not one refused.
      if (overBudget)
        await this.store.commit(this.state, {
          type: "response_over_budget",
          turnId,
          estimatedTokens: estimated,
          maxOutputTokens: budget,
        });
      for (const compaction of compactions)
        await this.store.commit(this.state, {
          type: "compaction_recorded",
          throughTurnId: compaction.throughTurnId,
          sourceTurnId: compaction.sourceTurnId,
          sha256: compaction.sha256,
        });
      return { response, turnId, resolvedStale, warnings };
    } catch (e) {
      if (e instanceof AlreadyAccepted) {
        await this.store.commit(this.state, { type: "candidate_duplicate", turnId: e.turnId });
        throw e;
      }
      const rejection = asRejection(e);
      if (bound) bound.attempts++;
      const envelope = rejectionEnvelope(rejection, {
        sessionId,
        ...(bound ? { turnId: bound.turnId, requestDigest: bound.requestDigest } : {}),
        openTurns: this.state.openTurns,
      });
      // A turn artifact rather than an inbox entry: inbox/ holds the operator's raw bytes and
      // nothing this process authored. Every rejection is already enumerated in the event log
      // with its stage and codes; this is the latest one in full, for the notice.
      await this.store.artifact(
        sessionId,
        `${bound ? bound.turnId : "unbound"}_rejection.json`,
        serialize(envelope),
      );
      this.state.lastRejection = {
        ...(bound ? { turnId: bound.turnId } : {}),
        at: new Date().toISOString(),
        envelope,
      };
      await this.store.commit(this.state, {
        type: "response_rejected",
        ...(bound ? { boundTurnId: bound.turnId } : {}),
        stage: rejection.stage,
        codes: rejection.issues.map((issue) => issue.code),
        error: rejection.message,
      });
      throw rejection;
    }
  }
  /**
   * `edit.not_found` on a file this turn's own request carried as source: the current text is
   * already in front of the model, so the advice is to copy from it, never to ask for it — an
   * ask for it would be refused as a duplicate of that very item. Labels are compared only to
   * choose advice, which authorizes nothing.
   */
  private inContext(rejection: ProtocolRejection, request: RequestEnvelope): ProtocolRejection {
    const issues = rejection.issues.map((issue): RejectionIssue => {
      const path = issue.detail?.path;
      if (issue.code !== "edit.not_found" || typeof path !== "string") return issue;
      const item = request.context.find(
        (x) => x.kind === "source" && (x.label === path || x.label.startsWith(`${path}:`)),
      );
      if (!item) return issue;
      const start = issue.detail?.closestStartLine;
      const end = issue.detail?.closestEndLine;
      return {
        ...issue,
        suggestions: [
          `${path} is in turn ${request.turnId}'s own context as ${item.label}, and that item is its current text. Copy each find verbatim from it; it must occur exactly once. Do not ask for ${path} again.`,
          ...(typeof start === "number" && typeof end === "number"
            ? [`The closest region is lines ${start}-${end} of that item.`]
            : []),
          "Keep each find short: a few distinctive lines are enough.",
        ],
      };
    });
    return new ProtocolRejection(rejection.stage, issues);
  }
  /**
   * The copyable refusal. It is derived from the stored diagnostic rather than recomputed, so
   * what the model is told is exactly what the harness recorded, and it advances no turn.
   */
  async copyRejection(): Promise<{
    json: string;
    envelope: RejectionEnvelope;
    bytes: number;
    secretWarnings: string[];
  }> {
    const stored = this.state.lastRejection;
    if (!stored) throw new Error("There is no rejection to copy");
    const json = serializeRequest(stored.envelope);
    const warnings = secretWarnings(json);
    await this.store.commit(this.state, {
      type: "rejection_disclosed",
      ...(stored.turnId ? { turnId: stored.turnId } : {}),
      stage: stored.envelope.stage,
      codes: stored.envelope.errors.map((error) => error.code),
      bytes: Buffer.byteLength(json),
      secretWarnings: warnings,
    });
    return {
      json,
      envelope: stored.envelope,
      bytes: Buffer.byteLength(json),
      secretWarnings: warnings,
    };
  }
  /** Drops a stored refusal the operator no longer wants carried into the next request. */
  async clearRejection(): Promise<void> {
    if (!this.state.lastRejection) throw new Error("There is no rejection to clear");
    const turnId = this.state.lastRejection.turnId;
    delete this.state.lastRejection;
    await this.store.commit(this.state, {
      type: "rejection_cleared",
      ...(turnId ? { turnId } : {}),
    });
  }
  private ask(id: string): AskEntry {
    const entry = this.state.askLedger.find((e) => e.id === id);
    if (!entry) throw new Error(`Unknown ask: ${id}`);
    return entry;
  }
  /**
   * Re-derived from the persisted response rather than recovered from the entry's display
   * string, which is a rendering and must never be re-parsed into a path.
   */
  private async resolutionFor(entry: AskEntry): Promise<AskResolution | undefined> {
    const response = responseSchema.parse(
      JSON.parse(
        await this.store.readArtifact(this.state.sessionId, `${entry.turnId}_response.json`),
      ),
    );
    return response.actions
      .flatMap((action, index) =>
        action.type === "request_context"
          ? resolveContextAsks(entry.turnId, index, action, [])
          : [],
      )
      .find((r) => r.entry.id === entry.id);
  }
  async grantAsk(id: string, override?: SourceSelection): Promise<void> {
    const entry = this.ask(id);
    if (entry.status !== "pending") throw new Error(`Ask is not pending: ${id}`);
    // Granting proceeds through ordinary source selection, so authorization keeps deriving only
    // from selected source context.
    let selection = override ?? (await this.resolutionFor(entry))?.selection;
    if (!selection)
      throw new Error(`Ask cannot be granted as a source selection: ${entry.display}`);
    // A model guessing at a file's length asks past its end. What exists of the range is
    // attached, and the model is told what it got; refusing would only cost a round trip. An
    // operator's own override is taken exactly as given.
    let supplied: string | undefined;
    let suppliedBy: AskEntry["suppliedBy"];
    if (!override) {
      const asked = normalizeSelection(selection);
      const fitted = fitSelection(asked, await this.context.sourceLineCount(this.root, asked.path));
      if (selectionLabel(fitted) !== selectionLabel(asked)) {
        selection = fitted;
        supplied = selectionLabel(fitted);
        suppliedBy = "eof";
      }
    } else if (entry.kind === "file") {
      // The operator chose other coordinates for a file ask; the model is told what it got, or
      // it would read the attachment as its own range and re-ask for the one it named.
      const label = selectionLabel(normalizeSelection(override));
      if (label !== entry.display) {
        supplied = label;
        suppliedBy = "operator";
      }
    }
    try {
      await this.addSelection(selection);
    } catch (cause) {
      // Two asks resolving to the same coordinates ask for one thing. The second grant's intent
      // — this item is in context — is already satisfied, so it succeeds rather than erroring.
      if (!String(cause).includes("already selected")) throw cause;
    }
    entry.status = "granted";
    if (supplied !== undefined) entry.supplied = supplied;
    if (suppliedBy !== undefined) entry.suppliedBy = suppliedBy;
    await this.store.commit(this.state, {
      type: "ask_granted",
      id,
      display: entry.display,
      ...(supplied === undefined ? {} : { supplied }),
    });
  }
  /**
   * Grants every pending `file` ask in one operator gesture. Search asks still need their
   * coordinates picked and command asks their own approval, so both are left untouched. A grant
   * that fails locally — the file has since vanished, say — skips that ask and reports it
   * instead of aborting the rest.
   */
  async grantAllAsks(): Promise<{
    granted: string[];
    failed: { id: string; display: string; error: string }[];
  }> {
    const pending = this.state.askLedger.filter(
      (entry) => entry.status === "pending" && entry.kind === "file",
    );
    if (!pending.length) throw new Error("No file asks are pending");
    const granted: string[] = [];
    const failed: { id: string; display: string; error: string }[] = [];
    for (const entry of pending) {
      try {
        await this.grantAsk(entry.id);
        granted.push(entry.display);
      } catch (cause) {
        failed.push({ id: entry.id, display: entry.display, error: (cause as Error).message });
      }
    }
    return { granted, failed };
  }
  async denyAsk(id: string, refusal: Refusal): Promise<void> {
    const entry = this.ask(id);
    if (entry.status !== "pending") throw new Error(`Ask is not pending: ${id}`);
    entry.status = "refused";
    entry.refusal = refusal;
    await this.store.commit(this.state, {
      type: "ask_refused",
      id,
      display: entry.display,
      refusal,
    });
  }
  async searchAsk(id: string): Promise<SearchHit[]> {
    const entry = this.ask(id);
    const found = await this.resolutionFor(entry);
    if (!found?.query) throw new Error(`Ask carries no search query: ${id}`);
    const hits = await this.repository.searchFixed(this.root, found.query.query, found.query.scope);
    // The hit list is what answers the ask, so it persists and travels with the next built
    // request as evidence. A re-run replaces it and makes it eligible to travel again.
    entry.hits = hits.map((hit) => ({ path: hit.path, line: hit.line, excerpt: hit.excerpt }));
    delete entry.carriedIn;
    await this.store.commit(this.state, {
      type: "ask_searched",
      id,
      display: entry.display,
      hitCount: hits.length,
    });
    return hits;
  }
  private commandAsk(id: string): AskEntry {
    const entry = this.ask(id);
    if (entry.kind !== "command" || entry.status === "refused")
      throw new Error(`Ask is not a runnable command ask: ${id}`);
    return entry;
  }
  private async record(
    entry: AskEntry,
    exitCode: number,
    stdout: string,
    stderr: string,
    truncated: boolean,
  ): Promise<void> {
    const base = commandBase(entry);
    const out = capture(stdout);
    const err = capture(stderr);
    await this.store.artifact(this.state.sessionId, `${base}.stdout.txt`, out.text);
    await this.store.artifact(this.state.sessionId, `${base}.stderr.txt`, err.text);
    await this.store.artifact(
      this.state.sessionId,
      `${base}.json`,
      serialize({
        askId: entry.id,
        command: entry.display,
        exitCode,
        truncated: truncated || out.truncated || err.truncated,
        at: new Date().toISOString(),
      }),
    );
    entry.status = "answered";
    // Fresh output has not been carried anywhere: a re-run makes the entry eligible again.
    delete entry.carriedIn;
  }
  async attachCommandOutput(
    askId: string,
    stdout: string,
    stderr: string,
    exitCode: number,
  ): Promise<void> {
    const entry = this.commandAsk(askId);
    await this.record(entry, exitCode, stdout, stderr, false);
    await this.store.commit(this.state, {
      type: "command_output_attached",
      askId,
      exitCode,
      bytes: Buffer.byteLength(stdout) + Buffer.byteLength(stderr),
    });
  }
  /**
   * The only path from this process to a child process. It is never reached from receive,
   * buildRequest, check, or apply: calling it is a distinct operator action, sibling to apply,
   * and the approval it represents is spent on this invocation alone.
   */
  async runCommand(askId: string, argv: string[]): Promise<CommandRun> {
    if (!this.allowCommands || !this.runner)
      throw new Error("Local command execution is disabled for this process");
    const entry = this.commandAsk(askId);
    const decision = inspectArgv(argv);
    if (!decision.allowed) throw new Error(`Refusing to run this command: ${decision.reason}`);
    if (!isOffered(argv, this.commandAllowlist))
      throw new Error(
        `Command is not in the operator allowlist for this repository: ${JSON.stringify(argv)}`,
      );
    const approval = sha256(canonicalize(argv));
    await this.store.commit(this.state, {
      type: "command_approved",
      askId,
      argv,
      sha256: approval,
    });
    const result = await this.runner.run(
      this.root,
      argv,
      commandEnv(process.env),
      COMMAND_LIMITS.timeoutMs,
      COMMAND_LIMITS.maxBytes,
    );
    // Validation commands routinely write files, so a review fingerprinted before this ran no
    // longer describes the worktree and the apply gate must be re-established from scratch.
    delete this.state.patchReview;
    await this.record(entry, result.code, result.stdout, result.stderr, result.truncated);
    await this.store.commit(this.state, {
      type: "command_executed",
      askId,
      argv,
      sha256: approval,
      code: result.code,
      durationMs: result.durationMs,
      stdoutBytes: Buffer.byteLength(result.stdout),
      stderrBytes: Buffer.byteLength(result.stderr),
    });
    return result;
  }
  async check(): Promise<void> {
    if (!this.state.activePatch || !this.state.activeRequest)
      throw new Error("There is no accepted active patch");
    const facts = inspectPatch(
      this.state.activePatch,
      this.state.activeRequest.constraints.allowedPaths,
      this.state.activeRequest.constraints.maxFiles,
    );
    const fingerprints = await this.repository.fingerprintPaths(this.root, facts.paths);
    const result = await this.repository.checkPatch(this.root, this.state.activePatch);
    if (result.code)
      throw new Error(
        `The patch no longer applies to the worktree (git apply --check exited ${result.code}): ${result.stderr.trim()}`,
      );
    // A re-check refreshes the gate, not the record of how the patch was made: created and
    // deleted paths, loose matches, and warnings from acceptance still describe it.
    this.state.patchReview = {
      ...this.state.patchReview,
      ...facts,
      fingerprints,
      checkedAt: new Date().toISOString(),
    };
    await this.store.commit(this.state, {
      type: "patch_checked",
      turnId: this.state.activeRequest.turnId,
      paths: facts.paths,
    });
  }
  /** Whether the held review still describes the worktree: present, and no affected file moved. */
  async reviewIsCurrent(): Promise<boolean> {
    const review = this.state.patchReview;
    if (!this.state.activePatch || !review) return false;
    const current = await this.repository.fingerprintPaths(this.root, review.paths);
    return canonicalize(current) === canonicalize(review.fingerprints);
  }
  async apply(): Promise<void> {
    const patch = this.state.activePatch,
      review = this.state.patchReview;
    if (!patch || !review) throw new Error("There is no checked active patch");
    const current = await this.repository.fingerprintPaths(this.root, review.paths);
    if (canonicalize(current) !== canonicalize(review.fingerprints))
      throw new Error(
        "A file this patch touches changed after it was checked. Nothing was applied; choose Review & apply again to re-check it.",
      );
    const result = await this.repository.applyPatch(this.root, patch);
    await this.store.commit(this.state, {
      type: "patch_applied",
      turnId: this.state.activeRequest?.turnId,
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
    });
    if (result.code) throw new Error(`git apply failed (${result.code}): ${result.stderr.trim()}`);
  }
}
