import { randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  AlreadyAccepted,
  COMMAND_ALLOWLIST_FILE,
  commandAllowlistFor,
  importForeignSessions,
  normalizeRepositoryPath,
  selectionLabel,
  sha256,
  templates,
  type CommandAllowlist,
  type Engine,
  type EngineOptions,
} from "@webilot/core";
import type { TemplateId } from "@webilot/domain";
import {
  CopilotChatSource,
  FileIndex,
  SessionStore,
  createWebilot,
  listReferenceFiles,
  resolveRepositoryPath,
  sameRoot,
} from "@webilot/infra";
import type {
  ChatState,
  ClientCommand,
  ClientQuery,
  CommandResult,
  Notice,
  QueryResults,
  RejectionView,
  RepoView,
  TemplateView,
  TurnView,
} from "./contract.js";
import { previewPatch } from "./patch-preview.js";
import { buildTranscript, diffStats } from "./transcript.js";

type SessionState = Engine["state"];
type SourceSelection = Parameters<Engine["addSelection"]>[0];
type Ok = Extract<CommandResult, { ok: true }>;
const ok = (extra: Omit<Ok, "ok"> = {}): CommandResult => ({ ok: true, ...extra });
const note = (text: string, tone: Notice["tone"] = "ok"): Notice => ({ text, tone });
const searchingNote = (count: number): string =>
  `Running ${count} search${count === 1 ? "" : "es"} locally; the hits appear on the reply as they land.`;
const SKILL_FILE = /^\.github\/skills\/([^/]+)\/SKILL\.md$/;
const MANY_FILES = 25;

/**
 * Read from the user configuration directory, never from the repository: a repository-controlled
 * allowlist is chosen by whoever wrote the repository.
 */
export async function loadCommandAllowlist(root: string): Promise<string[][]> {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  try {
    const file = JSON.parse(
      await readFile(join(base, COMMAND_ALLOWLIST_FILE), "utf8"),
    ) as CommandAllowlist;
    return commandAllowlistFor(file, root);
  } catch {
    return [];
  }
}

export interface ChatOptions extends Omit<EngineOptions, "commandAllowlist"> {
  /** Sessions home; defaults to WEBILOT_HOME or ~/.webilot. */
  home?: string;
}

/**
 * One repository's chat, shared by every client attached to it. It owns the engine and therefore
 * the session lock; clients never lock anything. Commands run one at a time, in arrival order,
 * because the engine is not reentrant, and every completed command republishes the state.
 */
export class ChatService {
  private engine?: Engine;
  private failure?: string;
  private queue: Promise<unknown> = Promise.resolve();
  private busy = 0;
  private version = 0;
  /** Distinguishes this process's states from a restarted host's, whose versions start over. */
  private readonly instance = randomUUID();
  private readonly listeners = new Set<(state: ChatState) => void>();
  private readonly noticeListeners = new Set<(notice: Notice) => void>();
  /** Work a command started but did not wait for; see `searchInBackground`. */
  private background: Promise<void> = Promise.resolve();
  private readonly artifacts = new Map<string, string>();
  private transcriptCache?: { key: string; views: TurnView[] };
  private inspected?: {
    at: number;
    value: Awaited<ReturnType<Engine["repository"]["inspect"]>> | undefined;
  };
  private previewCache?: { key: string; value: ChatState["preview"] };
  /** A notice produced outside any command, delivered with the next state. */
  private pending?: Notice;
  readonly index: FileIndex;

  constructor(
    readonly id: string,
    readonly root: string,
    private readonly options: ChatOptions = {},
  ) {
    this.index = new FileIndex(root);
  }

  /** Opens the engine and resumes this repository's most recent session, or starts one. */
  async start(): Promise<void> {
    try {
      const engine = await createWebilot(this.root, {
        ...this.options,
        open: false,
        commandAllowlist: await loadCommandAllowlist(this.root),
      });
      this.engine = engine;
      const latest = (await engine.store.summaries()).find((summary) => summary.state);
      if (latest) {
        try {
          await engine.open(latest.sessionId);
          return;
        } catch (cause) {
          // Held by another process. Starting fresh keeps this chat usable; the held session
          // stays exactly as it is.
          await engine.open();
          this.pending = note(
            `The latest session is held by another process (${(cause as Error).message}); a new one was started.`,
            "warn",
          );
          return;
        }
      }
      await engine.open();
    } catch (cause) {
      this.failure = (cause as Error).message;
    }
  }
  takeNotice(): Notice | undefined {
    const held = this.pending;
    delete this.pending;
    return held;
  }

  async close(): Promise<void> {
    // A background search commits to the session; let it land before the lock is released.
    await this.background;
    await this.engine?.store.release();
  }
  releaseSync(): void {
    this.engine?.store.releaseSync();
  }

  subscribe(listener: (state: ChatState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Notices produced by work that outlives the command that started it. A notice raised while
   * nobody listens is held and delivered by `takeNotice` instead of being lost.
   */
  onNotice(listener: (notice: Notice) => void): () => void {
    this.noticeListeners.add(listener);
    return () => this.noticeListeners.delete(listener);
  }

  private signal(notice: Notice): void {
    if (!this.noticeListeners.size) {
      this.pending = notice;
      return;
    }
    for (const listener of this.noticeListeners) listener(notice);
  }

  private last?: ChatState;
  private building?: Promise<ChatState>;
  private dirty = false;

  /**
   * Hands every subscriber the current state. Builds are coalesced: while one is running, any
   * number of further requests produce exactly one more build when it finishes.
   */
  publish(): Promise<ChatState> {
    if (this.building) {
      this.dirty = true;
      return this.building;
    }
    this.building = (async () => {
      let state: ChatState;
      do {
        this.dirty = false;
        state = await this.state();
        this.last = state;
        for (const listener of this.listeners) listener(state);
      } while (this.dirty);
      return state;
    })().finally(() => delete this.building);
    return this.building;
  }

  /** Only the busy flag moved: resend the last state rather than rebuilding it. */
  private announceBusy(): void {
    if (!this.last) return;
    const state: ChatState = { ...this.last, busy: this.busy > 0, version: ++this.version };
    this.last = state;
    for (const listener of this.listeners) listener(state);
  }

  private ready(): Engine {
    if (!this.engine?.hasSession()) throw new Error(this.failure ?? "No session is open");
    return this.engine;
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Runs one command after every earlier one, then republishes. Never throws. */
  command(command: ClientCommand): Promise<CommandResult> {
    this.busy++;
    this.announceBusy();
    return this.serial(async () => {
      try {
        return await this.execute(command);
      } catch (cause) {
        return { ok: false as const, error: (cause as Error).message };
      } finally {
        this.busy--;
        if (command.type === "applyPatch" || command.type === "attach") this.index.invalidate();
        if (command.type === "applyPatch") delete this.inspected;
        // The answer goes back at once; the state follows on the stream as soon as it is built.
        void this.publish();
      }
    });
  }

  async query<K extends ClientQuery["type"]>(
    query: Extract<ClientQuery, { type: K }>,
  ): Promise<QueryResults[K]> {
    const engine = this.ready();
    const result = await this.answer(engine, query as ClientQuery);
    return result as QueryResults[K];
  }

  private async answer(
    engine: Engine,
    query: ClientQuery,
  ): Promise<QueryResults[keyof QueryResults]> {
    switch (query.type) {
      case "files": {
        const limit = Math.min(Math.max(query.limit ?? 200, 1), 2000);
        const found = await this.index.search(query.query, limit, Math.max(query.offset ?? 0, 0));
        return {
          items: found.items.map(({ path, positions }) => ({ path, positions })),
          total: found.total,
          truncated: found.truncated,
        };
      }
      case "allFiles":
        return {
          paths: await this.index.list(),
          selected: engine.state.selections
            .filter((selection) => selection.start === undefined)
            .map((selection) => normalizeRepositoryPath(selection.path)),
        };
      case "tree":
        return this.index.children(query.dir);
      case "skills":
        return {
          available: await engine.context.discoverSkills(engine.root, engine.skillRoots),
          selected: [...engine.state.selectedSkills],
        };
      case "sessions": {
        const current = engine.state.sessionId;
        return (await engine.store.summaries()).map((summary) => {
          const state = summary.state;
          return {
            id: summary.sessionId,
            label: summary.name ?? summary.sessionId.slice(0, 8),
            description: state
              ? [
                  state.task ? state.task.slice(0, 60) : "no task yet",
                  `turn ${state.nextTurn}`,
                  state.updatedAt?.slice(0, 16).replace("T", " "),
                ]
                  .filter(Boolean)
                  .join(" · ")
              : `unreadable: ${summary.loadError ?? "unknown"}`,
            current: summary.sessionId === current,
          };
        });
      }
      case "patchFiles": {
        const patch = engine.state.activePatch;
        const review = engine.state.patchReview;
        if (!patch || !review) return [];
        return previewPatch(engine.root, patch, review.paths);
      }
    }
  }

  /** Adds one selection, treating "already selected" as done. Returns how many were added. */
  private async select(engine: Engine, selection: SourceSelection): Promise<number> {
    try {
      await engine.addSelection(selection);
      return 1;
    } catch (cause) {
      if (String(cause).includes("already selected")) return 0;
      throw cause;
    }
  }

  /**
   * Splits what a client named into repository-relative paths and files from elsewhere. An
   * absolute path in another folder or another repository is not refused: it becomes a list of
   * absolute files (a folder expanded) to attach as read-only reference.
   */
  private async namedPaths(paths: string[]): Promise<{ inside: string[]; outside: string[] }> {
    const inside: string[] = [];
    const outside: string[] = [];
    for (const raw of paths) {
      if (!/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(raw)) {
        inside.push(normalizeRepositoryPath(raw));
        continue;
      }
      const resolved = await resolveRepositoryPath(raw);
      const isDirectory = (await stat(raw)).isDirectory();
      if (!resolved || !sameRoot(resolved.root, this.root)) {
        outside.push(...(isDirectory ? await listReferenceFiles(raw) : [await realpath(raw)]));
        continue;
      }
      if (resolved.relative === "") {
        inside.push("");
        continue;
      }
      inside.push(isDirectory ? `${resolved.relative}/` : resolved.relative);
    }
    return { inside, outside: [...new Set(outside)] };
  }

  /** Adds one reference, treating "already selected" as done. Returns how many were added. */
  private async reference(engine: Engine, selection: SourceSelection): Promise<number> {
    try {
      await engine.addReference(selection);
      return 1;
    } catch (cause) {
      if (String(cause).includes("already selected")) return 0;
      throw cause;
    }
  }

  /** How a reference chip names its file: from the parent of this repository when it can. */
  private referenceDisplay(path: string): string {
    const rel = relative(dirname(this.root), path);
    return rel.startsWith("..") || isAbsolute(rel) ? path : rel.split(sep).join("/");
  }

  private async execute(command: ClientCommand): Promise<CommandResult> {
    const engine = this.ready();
    switch (command.type) {
      case "send": {
        // Typed text is the task only while there is none; after that it is what the operator
        // says with this one message, and the task — the goal it follows up on — stays intact.
        // Nothing is saved until the operator confirms, so a cancelled send changes nothing.
        const text = command.text.trim();
        const draft = engine.state.task.trim()
          ? text
            ? { message: text }
            : {}
          : text
            ? { task: text }
            : {};
        if (!command.confirmed) return this.buildConfirmation(engine, draft);
        if (draft.task !== undefined) await engine.setTask(draft.task);
        const built = await engine.buildRequest(
          draft.message === undefined ? {} : { message: draft.message },
          command.token,
        );
        return ok({
          copy: built.json,
          notice: note(
            [
              `Message ${built.turnId} is on your clipboard — paste it into your chat.`,
              ...built.warnings,
              ...(built.secretWarnings.length
                ? [`Secret scan: ${built.secretWarnings.join(", ")}`]
                : []),
            ].join(" "),
          ),
        });
      }
      case "accept":
        return this.accept(engine, command.raw);
      case "setTask": {
        const text = command.text.trim();
        if (!text) throw new Error("A task cannot be empty");
        if (text !== engine.state.task) await engine.setTask(text);
        return ok({ notice: note("Task saved. The next message carries it as changed.") });
      }
      case "setCriteria":
        await engine.setCriteria(command.lines);
        return ok();
      case "setSystemPrompt":
        await engine.setSystemPrompt(command.text);
        return ok();
      case "setTemplate": {
        if (!Object.hasOwn(templates, command.id))
          throw new Error(`Unknown template: ${command.id}`);
        await engine.setTemplate(command.id as TemplateId);
        return ok(
          command.id === "compact"
            ? {
                notice: note(
                  "This chat is set to ask for a compaction. Send it, paste the digest back, then pick your usual style again.",
                  "warn",
                ),
              }
            : {},
        );
      }
      case "setSkills": {
        const wanted = new Set(command.names.map((name) => name.toLowerCase()));
        const held = new Set(engine.state.selectedSkills.map((name) => name.toLowerCase()));
        for (const name of engine.state.selectedSkills.filter((n) => !wanted.has(n.toLowerCase())))
          await engine.removeSkill(name);
        for (const name of command.names.filter((n) => !held.has(n.toLowerCase())))
          await engine.addSkill(name);
        return ok();
      }
      case "attach": {
        const named = await this.namedPaths(command.paths);
        const listed = named.inside.some((path) => path === "" || path.endsWith("/"))
          ? await this.index.list()
          : [];
        const files = named.inside.flatMap((path) =>
          path === ""
            ? listed
            : path.endsWith("/")
              ? listed.filter((f) => f.startsWith(path))
              : [path],
        );
        const outside = named.outside;
        const total = files.length + outside.length;
        if (!total) throw new Error("The selection contains no files");
        if (!command.confirmed) {
          const skills = files.filter((path) => SKILL_FILE.test(path));
          if (total > MANY_FILES || skills.length)
            return ok({
              confirm: {
                title:
                  total > MANY_FILES
                    ? `Attach ${total} files to Webilot context?`
                    : `Attach ${skills.join(", ")} as source?`,
                detail: [
                  "Every attached file is packed whole into the next message.",
                  ...(outside.length
                    ? [
                        `${outside.length} of them are outside ${basename(this.root)} and go as read-only reference: the model sees them but cannot edit them.`,
                      ]
                    : []),
                  ...(skills.length
                    ? [
                        "A SKILL.md is usually attached as a skill (instructions) from the skills picker. Attached as source, the model sees it as a file it may edit.",
                      ]
                    : []),
                ].join("\n"),
                action: "Attach",
              },
            });
        }
        let added = 0;
        const single = total === 1 ? (files[0] ?? outside[0]!) : undefined;
        const range = command.range && single ? command.range : undefined;
        for (const path of files)
          added += await this.select(engine, range ? { path, ...range } : { path });
        for (const path of outside)
          added += await this.reference(engine, range ? { path, ...range } : { path });
        const shown = single && outside.length ? this.referenceDisplay(single) : single;
        const label = range
          ? `${shown}:${range.start}${range.end === range.start ? "" : `-${range.end ?? ""}`}`
          : `${added} file(s)`;
        const suffix = outside.length
          ? ` — ${outside.length === 1 && single ? "it is" : `${outside.length} from outside ${basename(this.root)} are`} read-only reference`
          : "";
        return ok({
          notice: note(
            added
              ? `Attached ${label}${suffix}`
              : "Everything in that selection was already attached",
          ),
        });
      }
      case "syncFiles": {
        const wanted = new Set(command.paths.map(normalizeRepositoryPath));
        const whole = new Set<string>();
        // Whole-file picks only manage whole-file selections; line ranges stay untouched.
        for (const selection of [...engine.state.selections])
          if (selection.start === undefined) {
            const path = normalizeRepositoryPath(selection.path);
            if (!wanted.has(path)) await engine.removeSelection(selectionLabel(selection));
            else whole.add(path);
          }
        let added = 0;
        for (const path of wanted)
          if (!whole.has(path)) added += await this.select(engine, { path });
        return ok(added ? { notice: note(`Attached ${added} file(s)`) } : {});
      }
      case "removeChip":
        if (command.kind === "skill") await engine.removeSkill(command.value);
        else await engine.removeSelection(command.value);
        return ok();
      case "clearContext":
        await engine.clearSelections();
        return ok({ notice: note("Source context cleared. Skills stay attached.") });
      case "copyTurn": {
        if (!command.confirmed) {
          const raw = await engine.store.readArtifact(
            engine.state.sessionId,
            `${command.turnId}_request.json`,
          );
          const persisted = JSON.parse(raw) as {
            context: { label: string }[];
            constraints: { allowedPaths: string[] };
          };
          return ok({
            confirm: {
              title: `Disclose message ${command.turnId} again?`,
              detail: [
                "This is a re-disclosure: these bytes have already left once, and the chat you paste them into now may never have seen this material.",
                "",
                `Included (${persisted.context.length}): ${persisted.context.map((x) => x.label).join(", ")}`,
                `Selected source: ${persisted.constraints.allowedPaths.join(", ") || "none"}`,
                "Re-copying allocates no turn; the harness rechecks the recorded digest first.",
              ].join("\n"),
              action: "Disclose and copy",
            },
          });
        }
        const copied = await engine.copyRequest(command.turnId);
        return ok({
          copy: copied.json,
          notice: note(
            `Message ${copied.turnId} is on your clipboard again.${copied.secretWarnings.length ? ` Secret scan: ${copied.secretWarnings.join(", ")}` : ""}`,
          ),
        });
      }
      case "discardTurn":
        if (!command.confirmed)
          return ok({
            confirm: {
              title: `Discard open message ${command.turnId}?`,
              detail: "A reply to it will then be rejected. The turn id is never reused.",
              action: "Discard",
              danger: true,
            },
          });
        await engine.discardTurn(command.turnId);
        return ok();
      case "applyPatch": {
        const patch = engine.state.activePatch;
        if (!patch) throw new Error("There is no accepted patch to apply");
        if (!command.confirmed) {
          // A review the worktree has moved past — a formatter, an edit, a command run — is
          // re-established before asking, so the dialog describes what would really happen.
          const rechecked = !(await engine.reviewIsCurrent());
          if (rechecked) await engine.check();
          const review = engine.state.patchReview!;
          const stats = diffStats(patch);
          return ok({
            confirm: {
              title: `Apply the reviewed patch (+${stats.additions} −${stats.deletions})?`,
              detail: [
                review.paths.join("\n"),
                ...(review.unselected?.length
                  ? ["", `Not selected as context: ${review.unselected.join(", ")}`]
                  : []),
                ...(rechecked
                  ? [
                      "",
                      "These files changed since the reply was accepted; the patch was re-checked and still applies.",
                    ]
                  : []),
                "",
                "Suggested commands remain inert; applying changes only these files.",
              ].join("\n"),
              action: "Apply patch",
              token: sha256(patch),
            },
          });
        }
        // The confirmation names one patch; a newer accepted reply is not what was reviewed.
        if (command.token !== undefined && command.token !== sha256(patch))
          throw new Error(
            "A different reply was accepted after you opened this review. Nothing was applied; review the new patch.",
          );
        await engine.apply();
        return ok({ notice: note("Patch applied.") });
      }
      case "grantAsk": {
        await engine.grantAsk(command.id);
        return ok({
          notice: note(
            [
              "Granted. The file is attached and will travel with the next message.",
              ...this.fitted(engine, [command.id]),
            ].join(" "),
          ),
        });
      }
      case "grantAllAsks": {
        const { granted, failed, ids } = await this.grantAll(engine);
        return ok({
          notice: note(
            [
              `Granted ${granted.length} file ask(s); they travel with the next message.`,
              ...this.fitted(engine, ids),
              ...failed.map((miss) => `Could not grant ${miss.display}: ${miss.error}`),
            ].join(" "),
            failed.length ? "warn" : "ok",
          ),
        });
      }
      case "acceptAllAsks": {
        const { granted, failed, ids } = await this.grantAll(engine, true);
        const searches = this.unrunSearches(engine.state.askLedger);
        if (searches.length) this.searchInBackground(searches.map((entry) => entry.id));
        return ok({
          notice: note(
            [
              granted.length
                ? `Granted ${granted.length} file ask(s); they travel with the next message.`
                : "",
              ...this.fitted(engine, ids),
              searches.length ? searchingNote(searches.length) : "",
              ...failed.map((miss) => `Could not grant ${miss.display}: ${miss.error}`),
            ]
              .filter(Boolean)
              .join(" ") || "Nothing was left to accept.",
            failed.length ? "warn" : "ok",
          ),
        });
      }
      case "searchAsk": {
        const hits = await engine.searchAsk(command.id);
        return ok({
          notice: note(
            hits.length
              ? `${hits.length} hit(s). They travel with the next message as coordinates; attach one as source, or deny the ask.`
              : "No hits in this repository. The no-match answer travels with the next message.",
            hits.length ? "ok" : "warn",
          ),
        });
      }
      case "grantAskHit":
        await engine.grantAsk(command.id, {
          path: command.path,
          start: command.line,
          end: command.line,
        });
        return ok({
          notice: note(
            `Granted ${command.path}:${command.line}. It travels with the next message.`,
          ),
        });
      case "denyAsk":
        await engine.denyAsk(command.id, command.reason);
        return ok();
      case "copyRejection": {
        const copy = await engine.copyRejection();
        return ok({
          copy: copy.json,
          notice: note(
            `Rejection notice copied (${copy.bytes} bytes). Paste it into the same chat.`,
          ),
        });
      }
      case "dismissRejection":
        // Another view, or an accepted reply, may have cleared it first; the wish is met.
        if (engine.state.lastRejection) await engine.clearRejection();
        return ok();
      case "newChat":
        if (!command.confirmed)
          return ok({
            confirm: {
              title: "Start a new Webilot session?",
              detail:
                "The current session stays on disk and can be reopened from the session list. Nothing is deleted.",
              action: "New session",
            },
          });
        await engine.newSession();
        return ok();
      case "switchSession":
        if (command.id !== engine.state.sessionId) await engine.switchSession(command.id);
        return ok();
      case "armHandoff":
        await engine.armHandoff(command.on);
        return ok({
          notice: note(
            command.on
              ? "Handoff armed. The next message carries a digest of this session for a fresh conversation."
              : "Handoff disarmed.",
          ),
        });
      case "importCopilotChat": {
        const source = new CopilotChatSource();
        const foreign = await source.discover(engine.root);
        if (!foreign.length)
          return ok({
            notice: note(
              `No ${source.label} conversations were found for ${basename(engine.root)}.`,
              "warn",
            ),
          });
        // A fresh store: the engine's own store holds the open session's writer lock, and the
        // import must neither trip over it nor release it.
        const report = await importForeignSessions(
          new SessionStore(engine.root, this.options.home),
          foreign,
          basename(engine.root),
        );
        const parts = [
          `${report.imported.length} imported`,
          ...(report.skippedExisting ? [`${report.skippedExisting} already imported`] : []),
          ...(report.skippedEmpty ? [`${report.skippedEmpty} empty skipped`] : []),
        ];
        return ok({ notice: note(`${source.label}: ${parts.join(", ")}.`) });
      }
    }
  }

  /** The disclosure gate: what a build would send, derived from the non-allocating preview. */
  private async buildConfirmation(
    engine: Engine,
    draft: { task?: string; message?: string },
  ): Promise<CommandResult> {
    const preview = await engine.previewRequest(draft);
    const armed = engine.state.handoff?.armed === true;
    const clip = (text: string): string => (text.length > 280 ? `${text.slice(0, 280)}…` : text);
    return ok({
      confirm: {
        title: `Send message ${preview.turnId} (≈${preview.estimatedTokens} tokens) to your web chat?`,
        token: preview.requestDigest,
        detail: [
          draft.task !== undefined
            ? `Task (new): ${clip(preview.task)}`
            : `Task: ${clip(preview.task)}`,
          ...(draft.message !== undefined ? [`This message: ${clip(draft.message)}`] : []),
          "",
          `${preview.bytes} bytes go to a shared clipboard every application here can read, and then into an untrusted web chat provider you do not control.`,
          ...(armed
            ? [
                "A handoff is armed: this re-discloses prior task text, notes, and paths to a conversation that has never seen them.",
              ]
            : []),
          "",
          `Included (${preview.included.length}): ${preview.included.map((x) => x.label).join(", ")}`,
          ...(preview.omitted.length
            ? [
                `Omitted whole for budget (${preview.omitted.length}): ${preview.omitted.map((x) => x.label).join(", ")}`,
              ]
            : []),
          `Editable paths: ${preview.allowedPaths.join(", ") || "none"}`,
          ...(preview.secretWarnings.length
            ? [`Secret scan (indicative only): ${preview.secretWarnings.join(", ")}`]
            : []),
        ].join("\n"),
        action: "Copy and send",
      },
    });
  }

  private async accept(engine: Engine, raw: string): Promise<CommandResult> {
    try {
      // Byte-exact: no trim, no CRLF normalization, no re-serialization anywhere on this path.
      const result = await engine.receive(raw);
      // A search ask is a fixed-string git grep that returns coordinates only and discloses
      // nothing until the operator sends; running it at once saves a click per search. The
      // reply is already accepted and persisted, so it goes back — and up into the transcript —
      // now; the searches follow as their own queued work and report on the stream.
      const searches = this.unrunSearches(
        engine.state.askLedger.filter((entry) => entry.turnId === result.turnId),
      );
      if (searches.length) this.searchInBackground(searches.map((entry) => entry.id));
      return ok({
        accepted: true,
        notice: note(
          [
            result.resolvedStale
              ? `Reply accepted for ${result.turnId} — it answered an older message than the last one you sent.`
              : `Reply accepted for ${result.turnId}.`,
            ...(searches.length ? [searchingNote(searches.length)] : []),
            ...result.warnings,
          ].join(" "),
          result.warnings.length ? "warn" : "ok",
        ),
      });
    } catch (cause) {
      if (cause instanceof AlreadyAccepted)
        return ok({ accepted: true, notice: note(cause.message, "warn") });
      // The stored rejection is published with the state; when the model can act on it, the
      // notice rides the clipboard at once.
      const stored = engine.state.lastRejection;
      if (stored && stored.envelope.stage !== "harness") {
        const copy = await engine.copyRejection().catch(() => undefined);
        if (copy)
          return {
            ok: false,
            error: (cause as Error).message,
            copy: copy.json,
            notice: note(
              "Rejected — the refusal notice is on your clipboard. Paste it into the same chat; the turn stays open and a corrected reply binds to it.",
              "danger",
            ),
          };
      }
      return {
        ok: false,
        error: (cause as Error).message,
        notice: note("Rejected. The details are below the reply box.", "danger"),
      };
    }
  }

  private unrunSearches(entries: SessionState["askLedger"]): SessionState["askLedger"] {
    return entries.filter(
      (entry) => entry.kind === "search" && entry.status === "pending" && entry.hits === undefined,
    );
  }

  /**
   * Runs search asks after the command that found them has answered. Each search is its own
   * queued step, so a command the operator sends meanwhile waits for one search rather than all
   * of them, and each step republishes so its hits appear as they land. The summary arrives as a
   * notice on the stream. An ask the operator ran, granted, or denied in the meantime is skipped.
   */
  private searchInBackground(ids: string[]): void {
    let ran = 0;
    let hits = 0;
    let failed = 0;
    this.busy++;
    this.announceBusy();
    const step = (id: string): Promise<void> =>
      this.serial(async () => {
        const engine = this.engine;
        const entry = engine?.hasSession()
          ? engine.state.askLedger.find((candidate) => candidate.id === id)
          : undefined;
        if (!engine || !entry || entry.status !== "pending" || entry.hits !== undefined) return;
        try {
          hits += (await engine.searchAsk(id)).length;
          ran++;
        } catch {
          failed++;
        }
        void this.publish();
      });
    const work = this.background
      .then(() => Promise.all(ids.map(step)))
      .then(() => {
        if (!ran && !failed) return;
        this.signal(
          note(
            [
              ran
                ? `Ran ${ran} search${ran === 1 ? "" : "es"} locally (${hits} hit${hits === 1 ? "" : "s"}); the results travel with your next message as coordinates.`
                : "",
              failed
                ? `${failed} search${failed === 1 ? "" : "es"} failed; run ${failed === 1 ? "it" : "them"} again from the ask.`
                : "",
            ]
              .filter(Boolean)
              .join(" "),
            failed ? "warn" : "ok",
          ),
        );
      })
      .finally(() => {
        this.busy--;
        void this.publish();
      });
    this.background = work.then(
      () => undefined,
      () => undefined,
    );
  }

  private async grantAll(
    engine: Engine,
    optional = false,
  ): Promise<{ granted: string[]; failed: { display: string; error: string }[]; ids: string[] }> {
    const ids = engine.state.askLedger
      .filter((entry) => entry.status === "pending" && entry.kind === "file")
      .map((entry) => entry.id);
    if (optional && !ids.length) return { granted: [], failed: [], ids };
    return { ...(await engine.grantAllAsks()), ids };
  }

  /** One sentence per granted ask that was attached as the part of its range the file has. */
  private fitted(engine: Engine, ids: string[]): string[] {
    return engine.state.askLedger
      .filter((entry) => ids.includes(entry.id) && entry.supplied !== undefined)
      .map(
        (entry) =>
          `${entry.display} runs past the end of the file, so ${entry.supplied} was attached; the model is told so with the next message.`,
      );
  }

  private async artifact(engine: Engine, turnId: string, name: string): Promise<string> {
    const key = `${engine.state.sessionId}/${turnId}/${name}`;
    const held = this.artifacts.get(key);
    if (held !== undefined) return held;
    const value = await engine.store.readArtifact(engine.state.sessionId, `${turnId}_${name}`);
    // Turn artifacts are write-once except the response, which a later accept may replace.
    if (name !== "response.json") this.artifacts.set(key, value);
    return value;
  }

  private rejectionView(state: SessionState): RejectionView | null {
    const stored = state.lastRejection;
    if (!stored) return null;
    return {
      stage: stored.envelope.stage,
      ...(stored.turnId ? { turnId: stored.turnId } : {}),
      turnOpen:
        stored.turnId !== undefined && state.openTurns.some((t) => t.turnId === stored.turnId),
      carried: stored.carriedIn !== undefined,
      message: stored.envelope.errors[0]?.message ?? "The reply was refused.",
      errors: stored.envelope.errors.map((error) => ({
        code: error.code,
        message: error.message,
        suggestions: [...error.suggestions],
      })),
      offerCopy: stored.envelope.stage !== "harness",
    };
  }

  /** The whole view model. Rendering never throws; a partial state still renders. */
  async state(): Promise<ChatState> {
    const message: ChatState = {
      type: "state",
      instance: this.instance,
      version: ++this.version,
      busy: this.busy > 0,
      connected: false,
      reason: this.failure ?? "Opening the repository…",
      session: null,
      repo: null,
      pendingAsks: [],
      task: "",
      chips: [],
      criteria: [],
      systemPrompt: "",
      templates: [],
      preview: null,
      openTurns: [],
      transcriptRev: "",
      transcript: [],
      rejection: null,
      flags: [],
      handoffArmed: false,
    };
    const engine = this.engine;
    if (!engine?.hasSession()) return message;
    const state = engine.state;
    message.connected = true;
    delete message.reason;
    try {
      message.session = {
        id: state.sessionId,
        label: state.name ?? state.sessionId.slice(0, 8),
        epoch: state.chatEpoch,
        epochStart: state.epochStartTurn,
      };
      message.task = state.task;
      message.criteria = [...state.acceptanceCriteria];
      message.systemPrompt = state.systemPrompt ?? "";
      message.handoffArmed = state.handoff?.armed === true;
      message.chips = [
        ...state.selections.map((selection) => ({
          label: selectionLabel(selection),
          value: selectionLabel(selection),
          kind: "source" as const,
        })),
        ...(state.references ?? []).map((reference) => ({
          label: `↗ ${this.referenceDisplay(selectionLabel(reference))}`,
          value: selectionLabel(reference),
          kind: "source" as const,
        })),
        ...state.selectedSkills.map((name) => ({
          label: name,
          value: name,
          kind: "skill" as const,
        })),
      ];
      message.templates = Object.keys(templates).map((id): TemplateView => ({
        id,
        text: templates[id as TemplateId],
        selected: id === state.template,
      }));
      message.openTurns = state.openTurns.map((turn) => ({
        turnId: turn.turnId,
        attempts: turn.attempts,
        builtAt: turn.builtAt,
      }));
      message.flags = [
        ...(state.handoff?.armed ? ["handoff armed"] : []),
        ...(state.continuation ? [`continuation from ${state.continuation.turnId}`] : []),
        ...(state.template !== "implement" ? [`style: ${state.template}`] : []),
      ];
      message.rejection = this.rejectionView(state);
      // Newest turn first. The engine lapses every pending ask when a message goes out and
      // supersedes older ones when a later reply lands, so what is pending is exactly what one
      // gesture may answer — including the asks of a late reply to an older message.
      message.pendingAsks = [...state.askLedger]
        .filter((entry) => entry.status === "pending")
        .sort((a, b) => Number(b.turnId) - Number(a.turnId))
        .map((entry) => ({
          id: entry.id,
          kind: entry.kind,
          display: entry.display,
          reason: entry.reason,
          canGrant: entry.kind === "file",
          canSearch: entry.kind === "search",
          ...(entry.kind === "search" && entry.hits ? { hits: entry.hits } : {}),
        }));
      // `git status` on a large worktree is the slowest part of a state; a few seconds of
      // staleness in a branch pill is not worth paying it on every click.
      if (!this.inspected || Date.now() - this.inspected.at > 3000)
        this.inspected = {
          at: Date.now(),
          value: await engine.repository.inspect(engine.root).catch(() => undefined),
        };
      const inspected = this.inspected.value;
      const repo: RepoView = {
        id: this.id,
        name: inspected?.rootName ?? basename(engine.root),
        branch: inspected?.branch ?? "",
        dirty: inspected?.dirty ?? false,
        root: engine.root,
      };
      message.repo = repo;
      // The transcript is a pure function of the event log and the projection, so it is rebuilt
      // only when either moved; every other publish reuses it.
      const key = `${state.sessionId}:${state.lastEventHash ?? ""}`;
      if (this.transcriptCache?.key !== key) {
        const events = await engine.store.readEvents(state.sessionId);
        const byText = new Map(Object.entries(templates).map(([id, text]) => [text, id] as const));
        this.transcriptCache = {
          key,
          views: await buildTranscript({
            events,
            state,
            read: (turnId, name) => this.artifact(engine, turnId, name),
            templateIdOf: (text) => byText.get(text),
          }),
        };
      }
      message.transcript = this.transcriptCache.views;
      message.transcriptRev = key;
      // Packing a preview reads and tokenizes every attached file; it is recomputed only when the
      // session moved, which every edit to task, selections, or skills does.
      if (state.task.trim()) {
        if (this.previewCache?.key !== key) {
          const preview = await engine.previewRequest().catch(() => undefined);
          this.previewCache = {
            key,
            value: preview
              ? { tokens: preview.estimatedTokens, omitted: preview.omitted.length }
              : null,
          };
        }
        message.preview = this.previewCache.value;
      }
    } catch {
      /* a partial state still renders; the transcript simply shows what was read */
    }
    return message;
  }
}
