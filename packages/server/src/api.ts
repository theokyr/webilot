import { readFile, readdir, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { parseSelection, templates, type Engine, type RepositoryInfo } from "@webilot/core";
import type { Refusal, SessionState, SourceSelection, TemplateId } from "@webilot/domain";
import type { z } from "zod";
import * as body from "./api-schema.js";
import type {
  AskEntry,
  BuildResult,
  CommandResult,
  CompactResult,
  CopyResult,
  FilePreview,
  GrantAllResult,
  Health,
  HandoffPreview,
  LockOwner,
  MutationResult,
  ReceiveResult,
  RejectionCopyResult,
  RequestPreview,
  SearchHit,
  SessionEvent,
  SessionListEntry,
  SkillEntry,
  SkillResult,
  Snapshot,
  TemplateEntry,
  TurnInventory,
} from "./contract.js";
import { ApiError, json, text, type Ctx, type Handler, type Reply, type Route } from "./router.js";
import { toSnapshot } from "./snapshot.js";
import type { Stream } from "./stream.js";

const ZERO = "0".repeat(64);
const TURN = /^\d{4,}$/;
const ARTIFACT =
  /^(?:request\.json|response\.json|response\.raw\.txt|response\.repaired\.txt|patch\.diff|rejection\.json|compaction\.json|command_\d+\.(?:json|stdout\.txt|stderr\.txt))$/;
const INBOX = /^[\w.-]+_[0-9a-f]{8}\.raw\.txt$/;
const nothing = (): void => undefined;

interface Mutation<T> {
  value: T;
  rev: number;
  snapshot: Snapshot;
}
interface Mark {
  sessionId?: string;
  hash?: string;
}

export interface ApiOptions {
  engine: Engine;
  repo: RepositoryInfo;
  stream: Stream;
  /** Session directory resolver from infra; the server never derives the on-disk layout. */
  sessionDir: (sessionId: string) => string;
  commandsEnabled: boolean;
  shutdown: (reason: string) => void;
}

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new ApiError(
    400,
    "bad-request",
    `Malformed request body: ${result.error.issues
      .map((issue) => `${issue.path.join(".") || "body"} ${issue.message}`)
      .join("; ")}`,
  );
}

async function list(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch {
    return [];
  }
}

/**
 * Holds every piece of server-local state and serializes every engine call through one promise
 * chain. The engine is not reentrant, and no route here re-derives a protocol, patch, or
 * disclosure decision: each one calls the engine and reports what it said.
 */
export class Api {
  readonly engine: Engine;
  readonly commandsEnabled: boolean;
  rev = 0;
  port = 0;
  private repo: RepositoryInfo;
  private readonly stream: Stream;
  private readonly sessionDir: (sessionId: string) => string;
  private readonly shutdown: (reason: string) => void;
  private skills: string[] = [];
  private chain: Promise<unknown> = Promise.resolve();
  private queued = 0;
  private stale = false;
  private patchRev = 0;
  private lastPatch: string | undefined;
  constructor(options: ApiOptions) {
    this.engine = options.engine;
    this.repo = options.repo;
    this.stream = options.stream;
    this.sessionDir = options.sessionDir;
    this.commandsEnabled = options.commandsEnabled;
    this.shutdown = options.shutdown;
  }
  async start(): Promise<void> {
    this.skills = await this.engine.context.discoverSkills(
      this.engine.root,
      this.engine.skillRoots,
    );
  }

  private session(): SessionState {
    if (!this.engine.hasSession()) throw new ApiError(409, "no-session", "No session is open");
    return this.engine.state;
  }
  private build(busy: boolean): Snapshot {
    return toSnapshot(this.engine, {
      repo: this.repo,
      rev: this.rev,
      busy,
      skills: this.skills,
      resolvedStale: this.stale,
      patchRev: this.patchRev,
    });
  }
  /** Outside the chain the caller is not itself queued work, so any depth means busy. */
  now(): Snapshot {
    return this.build(this.queued > 0);
  }
  health(): Health {
    return {
      ok: true,
      contract: "webilot-web/1",
      repoRoot: this.repo.root,
      repoName: this.repo.rootName,
      branch: this.repo.branch,
      dirty: this.repo.dirty,
      pid: process.pid,
      port: this.port,
      commandsEnabled: this.commandsEnabled,
    };
  }

  private queue<T>(work: () => Promise<T>): Promise<T> {
    const task = this.chain.then(work);
    this.chain = task.then(nothing, nothing);
    this.queued++;
    return task.finally(() => {
      this.queued--;
    });
  }
  private mark(): Mark {
    if (!this.engine.hasSession()) return {};
    return { sessionId: this.engine.state.sessionId, hash: this.engine.state.lastEventHash };
  }
  private async emit(mark: Mark): Promise<void> {
    if (!this.engine.hasSession()) return;
    const state = this.engine.state;
    if (mark.sessionId !== state.sessionId) return this.stream.desync("the open session changed");
    if (mark.hash === state.lastEventHash) return;
    try {
      const after = mark.hash && mark.hash !== ZERO ? { after: mark.hash } : {};
      for (const event of await this.engine.store.readEvents(state.sessionId, after))
        this.stream.publish(event);
    } catch (e) {
      this.stream.desync(`the verified event log could not be read: ${(e as Error).message}`);
    }
  }
  private async advance(mark: Mark): Promise<{ rev: number; snapshot: Snapshot }> {
    // Everything a snapshot reports is refreshed before the revision moves. Inspecting the
    // repository costs three subprocesses, and GET /api/snapshot is not serialized through this
    // chain: a snapshot served during that window would carry the new revision with stale repo
    // and patch facts, and a client deduping by revision would keep it for good.
    const repo = await this.engine.repository.inspect(this.engine.root);
    const patch = this.engine.hasSession() ? this.engine.state.activePatch : undefined;
    this.repo = repo;
    this.rev++;
    if (patch !== this.lastPatch) {
      this.lastPatch = patch;
      this.patchRev = this.rev;
    }
    await this.emit(mark);
    // The current task is itself queued, so anything beyond it is what makes the server busy.
    const snapshot = this.build(this.queued > 1);
    this.stream.broadcast(snapshot);
    return { rev: this.rev, snapshot };
  }
  /**
   * The rev is compared inside the chain, so a mismatch reflects the order calls actually ran
   * in, and a stale mutation touches nothing.
   *
   * The rev advances exactly when the work began. A precondition that throws synchronously —
   * no session, an unparseable selection spec — provably reached nothing and leaves it alone.
   * Anything that got as far as returning a promise advances even on rejection, because the
   * engine commits evidence before it refuses: a rejected candidate still writes an inbox
   * artifact and two events, and the operator must see them.
   */
  private mutate<T>(rev: number, work: () => Promise<T>): Promise<Mutation<T>> {
    return this.queue(async () => {
      if (rev !== this.rev)
        throw new ApiError(
          409,
          "stale",
          `This view is at revision ${rev} but the server is at ${this.rev}`,
          this.rev,
        );
      const mark = this.mark();
      return work().then(
        async (value) => ({ value, ...(await this.advance(mark)) }),
        async (error: unknown) => {
          await this.advance(mark);
          throw error;
        },
      );
    });
  }
  private inSession<T>(
    rev: number,
    work: (state: SessionState) => Promise<T>,
  ): Promise<Mutation<T>> {
    return this.mutate(rev, () => work(this.session()));
  }
  /** Serialized like a mutation but allocates no revision; still publishes committed events. */
  private read<T>(work: () => Promise<T>): Promise<T> {
    return this.queue(async () => {
      const mark = this.mark();
      try {
        return await work();
      } finally {
        await this.emit(mark);
      }
    });
  }
  private static result<T>(mutation: Mutation<T>): MutationResult {
    return { rev: mutation.rev, snapshot: mutation.snapshot };
  }

  subscribe(ctx: Ctx): null {
    const last = ctx.req.headers["last-event-id"] ?? ctx.url.searchParams.get("rev") ?? undefined;
    this.stream.add(ctx.res, this.now(), last !== undefined && Number(last) < this.rev);
    return null;
  }

  /**
   * Whether the recorded owner is still running, answered only when it is answerable: the lock
   * must name this same host, because a pid from another machine says nothing about a process
   * here. Signal 0 delivers nothing and only asks whether the process exists; EPERM means it
   * exists and belongs to someone else, which is still alive.
   */
  private static liveness(raw: Partial<LockOwner>): boolean | undefined {
    if (typeof raw.pid !== "number" || raw.hostname !== hostname()) return undefined;
    try {
      process.kill(raw.pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  }
  private async owner(sessionId: string): Promise<LockOwner | null> {
    const path = join(this.sessionDir(sessionId), "writer.lock");
    try {
      await stat(path);
    } catch {
      return null;
    }
    try {
      const raw = JSON.parse(
        await readFile(join(path, "owner.json"), "utf8"),
      ) as Partial<LockOwner>;
      const live = Api.liveness(raw);
      return {
        path,
        ...(typeof raw.pid === "number" ? { pid: raw.pid } : {}),
        ...(typeof raw.hostname === "string" ? { hostname: raw.hostname } : {}),
        ...(typeof raw.at === "string" ? { at: raw.at } : {}),
        ...(live === undefined ? {} : { live }),
      };
    } catch {
      // A lock with unreadable metadata is still a lock. Reporting the path lets the operator
      // run the manual recovery; pretending the session is free would invite a second writer.
      return { path };
    }
  }
  async sessions(): Promise<SessionListEntry[]> {
    const current = this.engine.hasSession() ? this.engine.state.sessionId : undefined;
    const summaries = await this.engine.store.summaries();
    return Promise.all(
      summaries.map(async (summary) => ({
        sessionId: summary.sessionId,
        ...(summary.name ? { name: summary.name } : {}),
        ...(summary.state
          ? {
              createdAt: summary.state.createdAt,
              updatedAt: summary.state.updatedAt,
              task: summary.state.task,
              nextTurn: summary.state.nextTurn,
              openTurns: summary.state.openTurns.length,
            }
          : {}),
        current: summary.sessionId === current,
        locked: await this.owner(summary.sessionId),
        readable: summary.state !== undefined,
        ...(summary.loadError ? { loadError: summary.loadError } : {}),
        verified: false as const,
      })),
    );
  }
  async newSession(rev: number, name?: string): Promise<MutationResult> {
    this.stale = false;
    return Api.result(await this.mutate(rev, () => this.engine.newSession(name)));
  }
  async resumeSession(rev: number, query: string): Promise<MutationResult> {
    this.stale = false;
    // Classified by the route rather than by reading the engine's sentence: a refusal here is
    // always "the resume did not happen", and the message — which carries the lock owner when
    // that is the cause — is passed through untouched. GET /api/sessions renders the owner.
    return Api.result(
      await this.mutate(rev, () => this.engine.switchSession(query)).catch((e: unknown) => {
        if (e instanceof ApiError) throw e;
        throw new ApiError(409, "engine", (e as Error).message);
      }),
    );
  }
  /**
   * Removes another writer's lock so the session can be opened here. Nothing about the previous
   * owner is inferred and nothing is opened as a side effect: the operator saw the owner and its
   * liveness in the listing, decided, and may now resume the session as a separate act.
   */
  async unlockSession(rev: number, sessionId: string): Promise<MutationResult> {
    return Api.result(
      await this.mutate(rev, () => this.engine.store.breakLock(sessionId)).catch((e: unknown) => {
        if (e instanceof ApiError) throw e;
        throw new ApiError(409, "engine", (e as Error).message);
      }),
    );
  }
  async copySession(rev: number, name?: string): Promise<MutationResult> {
    this.stale = false;
    return Api.result(await this.inSession(rev, () => this.engine.copySession(name)));
  }

  /** `after` resumes past a hash; `limit` then keeps the newest of what follows, never the oldest. */
  async log(url: URL): Promise<SessionEvent[]> {
    const state = this.session();
    const after = url.searchParams.get("after");
    const limit = Number(url.searchParams.get("limit"));
    return this.engine.store.readEvents(state.sessionId, {
      ...(after ? { after } : {}),
      ...(Number.isSafeInteger(limit) && limit > 0 ? { limit } : {}),
    });
  }
  async inventory(): Promise<TurnInventory> {
    const directory = this.sessionDir(this.session().sessionId);
    const turns = new Map<string, string[]>();
    for (const entry of await list(join(directory, "turns"))) {
      const cut = entry.indexOf("_");
      if (cut < 0 || !TURN.test(entry.slice(0, cut))) continue;
      const id = entry.slice(0, cut);
      const artifacts = turns.get(id) ?? [];
      artifacts.push(entry.slice(cut + 1));
      turns.set(id, artifacts);
    }
    return {
      turns: [...turns]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([turnId, artifacts]) => ({ turnId, artifacts: artifacts.sort() })),
      inbox: (await list(join(directory, "inbox"))).sort(),
    };
  }
  /** `turnId` is a turn identifier or the literal `inbox`; both name spaces are allowlisted. */
  async artifact(turnId: string, name: string): Promise<string> {
    const state = this.session();
    const missing = new ApiError(404, "not-found", `No such artifact: ${turnId}/${name}`);
    try {
      if (turnId === "inbox") {
        if (!INBOX.test(name)) throw missing;
        return await readFile(join(this.sessionDir(state.sessionId), "inbox", name), "utf8");
      }
      if (!TURN.test(turnId) || !ARTIFACT.test(name)) throw missing;
      return await this.engine.store.readArtifact(state.sessionId, `${turnId}_${name}`);
    } catch (e) {
      if (e instanceof ApiError) throw e;
      if ((e as NodeJS.ErrnoException).code === "ENOENT") throw missing;
      throw e;
    }
  }

  async setTask(rev: number, task: string): Promise<MutationResult> {
    return Api.result(await this.inSession(rev, () => this.engine.setTask(task)));
  }
  async setCriteria(rev: number, criteria: string[]): Promise<MutationResult> {
    return Api.result(await this.inSession(rev, () => this.engine.setCriteria(criteria)));
  }
  async setSystemPrompt(rev: number, systemPrompt: string): Promise<MutationResult> {
    return Api.result(await this.inSession(rev, () => this.engine.setSystemPrompt(systemPrompt)));
  }
  async setTemplate(rev: number, template: TemplateId): Promise<MutationResult> {
    return Api.result(await this.inSession(rev, () => this.engine.setTemplate(template)));
  }
  async setName(rev: number, name: string): Promise<MutationResult> {
    return Api.result(await this.inSession(rev, () => this.engine.setName(name)));
  }
  templates(): TemplateEntry[] {
    return Object.entries(templates).map(([id, text]) => ({ id: id as TemplateId, text }));
  }

  async files(url: URL): Promise<string[]> {
    const query = (url.searchParams.get("q") ?? "").toLowerCase();
    const requested = Number(url.searchParams.get("limit"));
    const limit =
      Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, 2000) : 200;
    const all = await this.engine.repository.listFiles(this.engine.root);
    return (query ? all.filter((path) => path.toLowerCase().includes(query)) : all).slice(0, limit);
  }
  /** Returns the exact bytes the packer would emit, sentinel included; nothing is selected. */
  async file(url: URL): Promise<FilePreview> {
    const path = url.searchParams.get("path");
    if (!path) throw new ApiError(400, "bad-request", "A file preview requires a path");
    const rawStart = url.searchParams.get("start");
    const rawEnd = url.searchParams.get("end");
    const selection: SourceSelection = { path };
    if (rawStart !== null && rawStart !== "") {
      const start = Number(rawStart);
      if (!Number.isSafeInteger(start) || start < 1)
        throw new ApiError(400, "bad-request", "Line numbers start at 1");
      // An absent end means the single line; an empty end means open-ended to EOF.
      const end = rawEnd === null ? start : rawEnd === "" ? null : Number(rawEnd);
      if (end !== null && (!Number.isSafeInteger(end) || end < start))
        throw new ApiError(400, "bad-request", "Range end precedes start");
      selection.start = start;
      selection.end = end;
    }
    const item = await this.engine.context.previewItem(this.engine.root, selection, 1);
    return {
      label: item.label,
      content: item.content,
      estimatedTokens: item.estimatedTokens,
      kind: item.kind,
    };
  }
  async addContext(rev: number, spec: string): Promise<MutationResult> {
    return Api.result(
      await this.inSession(rev, () => this.engine.addSelection(parseSelection(spec))),
    );
  }
  async addStructuredContext(rev: number, selection: SourceSelection): Promise<MutationResult> {
    return Api.result(await this.inSession(rev, () => this.engine.addSelection(selection)));
  }
  async removeContext(rev: number, value: string): Promise<MutationResult> {
    return Api.result(await this.inSession(rev, () => this.engine.removeSelection(value)));
  }
  async clearContext(rev: number): Promise<MutationResult> {
    return Api.result(await this.inSession(rev, () => this.engine.clearSelections()));
  }

  async skillList(): Promise<SkillEntry[]> {
    this.skills = await this.engine.context.discoverSkills(
      this.engine.root,
      this.engine.skillRoots,
    );
    const selected = new Set(
      (this.engine.hasSession() ? this.engine.state.selectedSkills : []).map((name) =>
        name.toLowerCase(),
      ),
    );
    return this.skills.map((name) => ({ name, selected: selected.has(name.toLowerCase()) }));
  }
  async addSkill(rev: number, name: string): Promise<SkillResult> {
    const mutation = await this.inSession(rev, () => this.engine.addSkill(name));
    return { ...Api.result(mutation), canonical: mutation.value };
  }
  async removeSkill(rev: number, name: string): Promise<MutationResult> {
    return Api.result(await this.inSession(rev, () => this.engine.removeSkill(name)));
  }

  preview(): Promise<RequestPreview> {
    return this.read(async () => {
      this.session();
      return this.engine.previewRequest();
    });
  }
  async buildRequest(rev: number): Promise<BuildResult> {
    const mutation = await this.inSession(rev, () => this.engine.buildRequest());
    return {
      ...Api.result(mutation),
      turnId: mutation.value.turnId,
      requestDigest: mutation.value.request.requestDigest,
      json: mutation.value.json,
      bytes: Buffer.byteLength(mutation.value.json),
      included: mutation.snapshot.projection?.included ?? [],
      omitted: mutation.snapshot.projection?.omitted ?? [],
      warnings: mutation.value.warnings,
      secretWarnings: mutation.value.secretWarnings,
    };
  }
  /**
   * Re-offers persisted bytes. No turn is allocated, and the engine rereads the artifact and
   * refuses bytes whose recomputed canonical digest is not the recorded one.
   *
   * A POST because it records: the engine commits `request_disclosed` once per call, and
   * events.jsonl is hash-chained evidence. Under GET a prefetch, a double-click, or a HEAD probe
   * would each write a disclosure that no operator performed.
   */
  async copyRequest(rev: number, turnId: string): Promise<CopyResult> {
    const mutation = await this.inSession(rev, () => this.engine.copyRequest(turnId));
    return {
      ...Api.result(mutation),
      turnId: mutation.value.turnId,
      requestDigest: mutation.value.requestDigest,
      json: mutation.value.json,
      bytes: mutation.value.bytes,
      secretWarnings: mutation.value.secretWarnings,
    };
  }
  async labelTurn(rev: number, turnId: string, destination: string): Promise<MutationResult> {
    return Api.result(await this.inSession(rev, () => this.engine.labelTurn(turnId, destination)));
  }
  async discardTurn(rev: number, turnId: string, reason?: string): Promise<MutationResult> {
    return Api.result(await this.inSession(rev, () => this.engine.discardTurn(turnId, reason)));
  }

  async receive(rev: number, raw: string): Promise<ReceiveResult> {
    const mutation = await this.inSession(rev, async () => {
      const result = await this.engine.receive(raw);
      this.stale = result.resolvedStale;
      return result;
    }).catch((e: unknown) => {
      if (e instanceof ApiError) throw e;
      // The engine's sentence names the boundary that refused the candidate; the operator
      // pastes a correction against the same still-open turn, so it is reported verbatim. The
      // stored diagnostic rides along so the client renders codes and suggestions rather than
      // matching prose, and it is read back from the projection rather than rebuilt here.
      const error = new ApiError(422, "rejected", (e as Error).message);
      const stored = this.engine.hasSession() ? this.engine.state.lastRejection : undefined;
      throw stored ? error.withRejection(stored.envelope) : error;
    });
    return {
      ...Api.result(mutation),
      turnId: mutation.value.turnId,
      resolvedStale: mutation.value.resolvedStale,
      status: mutation.value.response.status,
      summary: mutation.value.response.summary,
      ...(mutation.value.response.message === undefined
        ? {}
        : { message: mutation.value.response.message }),
      actions: mutation.value.response.actions,
      warnings: mutation.value.warnings,
      ...(mutation.snapshot.patchReview ? { patchReview: mutation.snapshot.patchReview } : {}),
    };
  }
  /** Hands back the stored refusal for pasting. It advances no turn and grants no authority. */
  async copyRejection(rev: number): Promise<RejectionCopyResult> {
    const mutation = await this.inSession(rev, () => this.engine.copyRejection());
    return {
      ...Api.result(mutation),
      json: mutation.value.json,
      envelope: mutation.value.envelope,
      bytes: mutation.value.bytes,
      secretWarnings: mutation.value.secretWarnings,
    };
  }
  async clearRejection(rev: number): Promise<MutationResult> {
    return Api.result(await this.inSession(rev, () => this.engine.clearRejection()));
  }
  patch(): string {
    const patch = this.session().activePatch;
    if (!patch) throw new ApiError(404, "not-found", "There is no accepted active patch");
    return patch;
  }
  async check(rev: number): Promise<MutationResult> {
    return Api.result(await this.inSession(rev, () => this.engine.check()));
  }
  async apply(rev: number): Promise<MutationResult> {
    return Api.result(await this.inSession(rev, () => this.engine.apply()));
  }

  asks(): AskEntry[] {
    return this.session().askLedger.map((entry) => ({ ...entry }));
  }
  /**
   * A GET although it spawns `git grep`: the run is read-only, commits nothing, leaves the ask
   * pending, and takes a fixed argument vector whose fixed-string query comes from the persisted
   * response rather than the URL. Repeating it costs a bounded search and records nothing.
   */
  search(id: string): Promise<SearchHit[]> {
    return this.read(async () => {
      this.session();
      return this.engine.searchAsk(id);
    });
  }
  async grantAsk(rev: number, id: string, spec?: string): Promise<MutationResult> {
    return Api.result(
      await this.inSession(rev, () =>
        spec === undefined
          ? this.engine.grantAsk(id)
          : this.engine.grantAsk(id, parseSelection(spec)),
      ),
    );
  }
  async denyAsk(rev: number, id: string, refusal: Refusal): Promise<MutationResult> {
    return Api.result(await this.inSession(rev, () => this.engine.denyAsk(id, refusal)));
  }
  async grantAllAsks(rev: number): Promise<GrantAllResult> {
    const mutation = await this.inSession(rev, () => this.engine.grantAllAsks());
    return {
      ...Api.result(mutation),
      granted: mutation.value.granted,
      failed: mutation.value.failed,
    };
  }
  async attachOutput(
    rev: number,
    id: string,
    stdout: string,
    stderr: string,
    exitCode: number,
  ): Promise<MutationResult> {
    return Api.result(
      await this.inSession(rev, () =>
        this.engine.attachCommandOutput(id, stdout, stderr, exitCode),
      ),
    );
  }
  async runCommand(rev: number, id: string, argv: string[]): Promise<CommandResult> {
    // Execution is a distinct operator action, architecturally sibling to apply, and off unless
    // this process was started with --allow-commands.
    if (!this.commandsEnabled)
      throw new ApiError(403, "forbidden", "Local command execution is disabled for this process");
    const mutation = await this.inSession(rev, () => this.engine.runCommand(id, argv));
    return {
      ...Api.result(mutation),
      code: mutation.value.code,
      stdout: mutation.value.stdout,
      stderr: mutation.value.stderr,
      truncated: mutation.value.truncated,
      durationMs: mutation.value.durationMs,
    };
  }

  async armHandoff(rev: number, on: boolean): Promise<MutationResult> {
    return Api.result(await this.inSession(rev, () => this.engine.armHandoff(on)));
  }
  handoff(): Promise<HandoffPreview> {
    return this.read(async () => {
      this.session();
      return this.engine.previewHandoff();
    });
  }
  async compact(rev: number): Promise<CompactResult> {
    const mutation = await this.inSession(rev, async () => {
      // The template is left on "compact" rather than silently restored, so the snapshot always
      // states which template the next build will actually use.
      await this.engine.setTemplate("compact");
      return this.engine.buildRequest();
    });
    return {
      ...Api.result(mutation),
      turnId: mutation.value.turnId,
      json: mutation.value.json,
    };
  }
  /** Only the guard runs here. Shutdown itself starts once the reply has flushed. */
  requestShutdown(rev: number): Promise<{ ok: true }> {
    return this.queue(async () => {
      if (rev !== this.rev)
        throw new ApiError(
          409,
          "stale",
          `This view is at revision ${rev} but the server is at ${this.rev}`,
          this.rev,
        );
      return { ok: true as const };
    });
  }
  shutdownNow(): void {
    this.shutdown("the operator requested shutdown");
  }
}

export function routes(api: Api): Route[] {
  const get = (pattern: string, handler: Handler): Route => ({ method: "GET", pattern, handler });
  const post = (pattern: string, handler: Handler): Route => ({ method: "POST", pattern, handler });
  const plain = (status: number, value: string): Reply =>
    text(status, value, "text/plain; charset=utf-8");
  return [
    get("/api/health", () => json(200, api.health())),
    get("/api/events", (c) => api.subscribe(c)),
    get("/api/snapshot", () => json(200, api.now())),
    get("/api/templates", () => json(200, api.templates())),
    get("/api/sessions", async () => json(200, await api.sessions())),
    post("/api/sessions", async (c) => {
      const b = parse(body.createSession, c.body);
      return json(200, await api.newSession(b.rev, b.name));
    }),
    post("/api/sessions/resume", async (c) => {
      const b = parse(body.resumeSession, c.body);
      return json(200, await api.resumeSession(b.rev, b.query));
    }),
    post("/api/sessions/unlock", async (c) => {
      const b = parse(body.unlockSession, c.body);
      return json(200, await api.unlockSession(b.rev, b.sessionId));
    }),
    post("/api/sessions/copy", async (c) => {
      const b = parse(body.copySession, c.body);
      return json(200, await api.copySession(b.rev, b.name));
    }),
    post("/api/session/name", async (c) => {
      const b = parse(body.setName, c.body);
      return json(200, await api.setName(b.rev, b.name));
    }),
    get("/api/session/events", async (c) => json(200, await api.log(c.url))),
    get("/api/session/turns", async () => json(200, await api.inventory())),
    get("/api/session/turns/:turnId/:artifact", async (c) =>
      plain(200, await api.artifact(c.params.turnId!, c.params.artifact!)),
    ),
    get("/api/session/patch", () => text(200, api.patch(), "text/x-diff; charset=utf-8")),
    post("/api/session/task", async (c) => {
      const b = parse(body.setTask, c.body);
      return json(200, await api.setTask(b.rev, b.task));
    }),
    post("/api/session/criteria", async (c) => {
      const b = parse(body.setCriteria, c.body);
      return json(200, await api.setCriteria(b.rev, b.criteria));
    }),
    post("/api/session/system-prompt", async (c) => {
      const b = parse(body.setSystemPrompt, c.body);
      return json(200, await api.setSystemPrompt(b.rev, b.systemPrompt));
    }),
    post("/api/session/template", async (c) => {
      const b = parse(body.setTemplate, c.body);
      return json(200, await api.setTemplate(b.rev, b.template));
    }),
    get("/api/files", async (c) => json(200, await api.files(c.url))),
    get("/api/file", async (c) => json(200, await api.file(c.url))),
    post("/api/context", async (c) => {
      const b = parse(body.addContext, c.body);
      return json(200, await api.addContext(b.rev, b.spec));
    }),
    post("/api/context/selection", async (c) => {
      const b = parse(body.addStructuredContext, c.body);
      const selection: SourceSelection =
        b.mode === "whole" ? { path: b.path } : { path: b.path, start: b.start, end: b.end };
      return json(200, await api.addStructuredContext(b.rev, selection));
    }),
    post("/api/context/remove", async (c) => {
      const b = parse(body.removeContext, c.body);
      return json(200, await api.removeContext(b.rev, b.value));
    }),
    post("/api/context/clear", async (c) => {
      const b = parse(body.revBody, c.body);
      return json(200, await api.clearContext(b.rev));
    }),
    get("/api/skills", async () => json(200, await api.skillList())),
    post("/api/skills", async (c) => {
      const b = parse(body.addSkill, c.body);
      return json(200, await api.addSkill(b.rev, b.name));
    }),
    post("/api/skills/remove", async (c) => {
      const b = parse(body.removeSkill, c.body);
      return json(200, await api.removeSkill(b.rev, b.name));
    }),
    get("/api/request/preview", async () => json(200, await api.preview())),
    post("/api/request/build", async (c) => {
      const b = parse(body.revBody, c.body);
      return json(200, await api.buildRequest(b.rev));
    }),
    post("/api/request/:turnId/copy", async (c) => {
      const b = parse(body.revBody, c.body);
      return json(200, await api.copyRequest(b.rev, c.params.turnId!));
    }),
    post("/api/turns/:turnId/label", async (c) => {
      const b = parse(body.labelTurn, c.body);
      return json(200, await api.labelTurn(b.rev, c.params.turnId!, b.destination));
    }),
    post("/api/turns/:turnId/discard", async (c) => {
      const b = parse(body.discardTurn, c.body);
      return json(200, await api.discardTurn(b.rev, c.params.turnId!, b.reason));
    }),
    post("/api/response/receive", async (c) => {
      const b = parse(body.receive, c.body);
      return json(200, await api.receive(b.rev, b.raw));
    }),
    post("/api/response/rejection/copy", async (c) => {
      const b = parse(body.revBody, c.body);
      return json(200, await api.copyRejection(b.rev));
    }),
    post("/api/response/rejection/clear", async (c) => {
      const b = parse(body.revBody, c.body);
      return json(200, await api.clearRejection(b.rev));
    }),
    post("/api/patch/check", async (c) => {
      const b = parse(body.revBody, c.body);
      return json(200, await api.check(b.rev));
    }),
    post("/api/patch/apply", async (c) => {
      const b = parse(body.revBody, c.body);
      return json(200, await api.apply(b.rev));
    }),
    get("/api/asks", () => json(200, api.asks())),
    post("/api/asks/grant-all", async (c) => {
      const b = parse(body.revBody, c.body);
      return json(200, await api.grantAllAsks(b.rev));
    }),
    get("/api/asks/:id/search", async (c) => json(200, await api.search(c.params.id!))),
    post("/api/asks/:id/grant", async (c) => {
      const b = parse(body.grantAsk, c.body);
      return json(200, await api.grantAsk(b.rev, c.params.id!, b.spec));
    }),
    post("/api/asks/:id/deny", async (c) => {
      const b = parse(body.denyAsk, c.body);
      return json(200, await api.denyAsk(b.rev, c.params.id!, b.refusal));
    }),
    post("/api/asks/:id/output", async (c) => {
      const b = parse(body.attachOutput, c.body);
      return json(200, await api.attachOutput(b.rev, c.params.id!, b.stdout, b.stderr, b.exitCode));
    }),
    post("/api/asks/:id/run", async (c) => {
      const b = parse(body.runCommand, c.body);
      return json(200, await api.runCommand(b.rev, c.params.id!, b.argv));
    }),
    post("/api/handoff/arm", async (c) => {
      const b = parse(body.armHandoff, c.body);
      return json(200, await api.armHandoff(b.rev, b.on));
    }),
    get("/api/handoff/preview", async () => json(200, await api.handoff())),
    post("/api/compact", async (c) => {
      const b = parse(body.revBody, c.body);
      return json(200, await api.compact(b.rev));
    }),
    post("/api/shutdown", async (c) => {
      const b = parse(body.revBody, c.body);
      const result = await api.requestShutdown(b.rev);
      // closeAllConnections() destroys this very socket, so the teardown waits for the reply
      // to be on the wire; otherwise the operator sees a reset instead of an acknowledgement.
      c.res.on("finish", () => api.shutdownNow());
      return json(200, result);
    }),
  ];
}
