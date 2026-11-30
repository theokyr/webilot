import {
  appendFile,
  cp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir, hostname } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  canonicalize,
  DEFAULT_SYSTEM_PROMPT,
  SUPERSEDED_SYSTEM_PROMPTS,
  MAX_SYSTEM_PROMPT_CHARS,
  sha256,
  type ReadEventsOptions,
  type SessionStorePort,
  type SessionSummary,
} from "@webilot/core";
import type { SessionEvent, SessionState } from "@webilot/domain";
const ZERO = "0".repeat(64);
type ChainedEvent = SessionEvent & { eventHash: string };

/**
 * Where every project's sessions live. `WEBILOT_HOME` overrides it — a relative value is resolved
 * against the process working directory so a test or a wrapper script can point it anywhere.
 */
export function webilotHome(): string {
  const supplied = process.env.WEBILOT_HOME;
  if (supplied) return isAbsolute(supplied) ? supplied : resolve(supplied);
  return join(homedir(), ".webilot");
}

/**
 * The directory name a repository gets under `projects/`, in the shape Claude Code and Codex use:
 * the absolute path with every run of non-alphanumerics folded to a single dash, so the operator
 * can read the listing and find their own repository in it.
 *
 * Two different paths can in principle fold to the same name. That is why the name alone never
 * decides which sessions belong to a repository: `summaries()` keeps only the sessions whose own
 * persisted `repositoryRoot` is this root.
 */
export function projectSlug(root: string): string {
  const folded = root.replace(/[^A-Za-z0-9]+/g, "-").replace(/-+$/, "");
  return folded || "root";
}

export class SessionStore implements SessionStorePort {
  /** `<home>/projects/<slug>/`. Holds `project.json` beside `sessions/`. */
  readonly projectDir: string;
  readonly base: string;
  /** The in-repository layout used before sessions moved into the home directory. */
  readonly legacyBase: string;
  private readonly locks = new Set<string>();
  constructor(
    readonly root: string,
    home: string = webilotHome(),
  ) {
    this.projectDir = join(home, "projects", projectSlug(root));
    this.base = join(this.projectDir, "sessions");
    this.legacyBase = join(root, ".webilot", "sessions");
  }
  dir(id: string): string {
    return join(this.base, id);
  }
  /**
   * Records which repository this project directory belongs to. Written on every mkdir of a
   * session directory rather than once, because the operator may delete the project directory
   * between runs and the marker is what makes an otherwise opaque slug legible.
   */
  private async markProject(): Promise<void> {
    await mkdir(this.projectDir, { recursive: true });
    await writeFile(
      join(this.projectDir, "project.json"),
      `${JSON.stringify({ repositoryRoot: this.root, slug: projectSlug(this.root) }, null, 2)}\n`,
    );
  }
  /**
   * Moves session directories written by an older Webilot out of the repository. A session whose
   * identifier already exists under the new base is left where it is rather than merged: the
   * operator is told, and nothing they might still be holding a lock on is overwritten.
   */
  async migrateLegacySessions(): Promise<string[]> {
    let names: string[];
    try {
      names = await readdir(this.legacyBase);
    } catch {
      return [];
    }
    if (!names.length) return [];
    const moved: string[] = [];
    await this.markProject();
    await mkdir(this.base, { recursive: true });
    for (const name of names) {
      const from = join(this.legacyBase, name);
      const to = this.dir(name);
      try {
        await readdir(to);
        continue;
      } catch {
        /* the destination does not exist, which is the only case that may be moved */
      }
      try {
        await rename(from, to);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
        // A different filesystem cannot be renamed across. Copy first, and only remove the
        // original once the copy is complete, so an interrupted migration loses nothing.
        await cp(from, to, { recursive: true });
        await rm(from, { recursive: true, force: true });
      }
      moved.push(name);
    }
    // Only the now-empty scaffolding is removed; rmdir refuses a directory that still holds
    // anything, so nothing the operator kept under .webilot is taken with it.
    await rmdir(this.legacyBase).catch(() => undefined);
    await rmdir(join(this.root, ".webilot")).catch(() => undefined);
    return moved;
  }
  private plain(name: string): string {
    if (!name || name.includes("..") || /[/\\\0]/.test(name))
      throw new Error(`Refusing an artifact name that is not a plain filename: ${name}`);
    return name;
  }
  async summaries(): Promise<SessionSummary[]> {
    let names: string[];
    try {
      names = await readdir(this.base);
    } catch {
      return [];
    }
    const out: SessionSummary[] = [];
    for (const sessionId of names) {
      try {
        const state = await this.load(sessionId, false);
        // The slug is a readable name, not an identity. A session that records a different
        // repository root is another repository's, whatever directory it was found in.
        if (state.repositoryRoot !== this.root) continue;
        out.push({ sessionId, state, ...(state.name ? { name: state.name } : {}) });
      } catch (e) {
        out.push({ sessionId, loadError: (e as Error).message });
      }
    }
    return out.sort((a, b) => (b.state?.updatedAt ?? "").localeCompare(a.state?.updatedAt ?? ""));
  }
  async list(): Promise<SessionState[]> {
    return (await this.summaries()).flatMap((s) => (s.state ? [s.state] : []));
  }
  async create(name?: string, source?: SessionState): Promise<SessionState> {
    if (this.locks.size)
      throw new Error("Release the held session lock before creating another session");
    const now = new Date().toISOString();
    const id = randomUUID().replaceAll("-", "");
    const state: SessionState = {
      schemaVersion: 1,
      sessionId: id,
      repositoryRoot: this.root,
      createdAt: now,
      updatedAt: now,
      task: source?.task ?? "",
      acceptanceCriteria: source?.acceptanceCriteria ?? [],
      systemPrompt: source?.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
      template: source?.template ?? "implement",
      selections: source?.selections ?? [],
      selectedSkills: source?.selectedSkills ?? [],
      nextTurn: 1,
      openTurns: [],
      askLedger: [],
      compactions: [],
      chatEpoch: 1,
      epochStartTurn: "0001",
      lastEventHash: ZERO,
      ...(name ? { name } : {}),
    };
    await this.markProject();
    await mkdir(join(this.dir(id), "turns"), { recursive: true });
    await this.acquire(id);
    await this.commit(state, {
      type: source ? "session_copied" : "session_created",
      ...(source ? { sourceSessionId: source.sessionId } : {}),
    });
    return state;
  }
  async acquire(id: string): Promise<string> {
    const dir = this.dir(id);
    await mkdir(dir, { recursive: true });
    const path = join(dir, "writer.lock");
    try {
      await mkdir(path);
      await writeFile(
        join(path, "owner.json"),
        JSON.stringify({
          // The kernel's answer rather than an environment variable: HOSTNAME is a shell
          // convenience that is usually not exported, and a lock that cannot name its host
          // cannot be told apart from one held on another machine.
          pid: process.pid,
          hostname: hostname(),
          at: new Date().toISOString(),
        }),
      );
      this.locks.add(path);
      return path;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let owner = "unknown";
      try {
        owner = await readFile(join(path, "owner.json"), "utf8");
      } catch {
        owner = "unreadable owner metadata";
      }
      throw new Error(
        `Session is locked by ${owner}. Remove stale lock only after verifying its owner is not live.`,
      );
    }
  }
  async release(path?: string): Promise<void> {
    for (const held of path ? [path] : [...this.locks]) {
      await rm(held, { recursive: true, force: true });
      this.locks.delete(held);
    }
  }
  /**
   * Removes another writer's lock. This is recovery, not coordination: a lock this process is
   * itself holding is refused, because releasing it here would leave the engine writing to a
   * session it no longer owns and a second process free to claim it.
   *
   * Whether the previous owner is really gone is not knowable from here, so it is not claimed.
   * The caller shows the recorded owner and whatever liveness it could establish, and the
   * operator decides.
   */
  async breakLock(id: string): Promise<void> {
    const path = join(this.dir(id), "writer.lock");
    if (this.locks.has(path))
      throw new Error("This process holds that lock; switch away from the session instead");
    try {
      await readdir(path);
    } catch {
      throw new Error(`Session ${id} is not locked`);
    }
    await rm(path, { recursive: true, force: true });
  }
  releaseSync(): void {
    for (const held of this.locks) {
      try {
        rmSync(held, { recursive: true, force: true });
      } catch {
        /* an unreleasable lock is reported by the next acquire, not by a dying process */
      }
    }
    this.locks.clear();
  }
  async load(id: string, verify = true): Promise<SessionState> {
    const state = JSON.parse(
      await readFile(join(this.dir(id), "state.json"), "utf8"),
    ) as SessionState;
    if (
      state.schemaVersion !== 1 ||
      !state.sessionId ||
      !state.repositoryRoot ||
      !Array.isArray(state.selections) ||
      !Array.isArray(state.acceptanceCriteria)
    )
      throw new Error("Malformed session projection");
    // Fields introduced after a projection was written load with documented safe
    // defaults; a present-but-wrong shape is still malformed.
    if (state.references !== undefined && !Array.isArray(state.references))
      throw new Error("Malformed session projection");
    if (state.chatPaths !== undefined && !Array.isArray(state.chatPaths))
      throw new Error("Malformed session projection");
    if (state.taskSetAt !== undefined && typeof state.taskSetAt !== "string")
      throw new Error("Malformed session projection");
    if (state.selectedSkills === undefined) state.selectedSkills = [];
    else if (!Array.isArray(state.selectedSkills)) throw new Error("Malformed session projection");
    if (state.systemPrompt === undefined) state.systemPrompt = DEFAULT_SYSTEM_PROMPT;
    else if (
      typeof state.systemPrompt !== "string" ||
      state.systemPrompt.length > MAX_SYSTEM_PROMPT_CHARS
    )
      throw new Error("Malformed session projection");
    else if (SUPERSEDED_SYSTEM_PROMPTS.includes(state.systemPrompt))
      state.systemPrompt = DEFAULT_SYSTEM_PROMPT;
    if (state.openTurns === undefined)
      // A pre-open-turn projection recorded its one outstanding request in activeRequest.
      state.openTurns = state.activeRequest
        ? [
            {
              turnId: state.activeRequest.turnId,
              requestDigest: state.activeRequest.requestDigest,
              builtAt: state.updatedAt,
              attempts: 0,
            },
          ]
        : [];
    else if (!Array.isArray(state.openTurns)) throw new Error("Malformed session projection");
    if (state.askLedger === undefined) state.askLedger = [];
    else if (!Array.isArray(state.askLedger)) throw new Error("Malformed session projection");
    if (state.compactions === undefined) state.compactions = [];
    else if (!Array.isArray(state.compactions)) throw new Error("Malformed session projection");
    if (state.chatEpoch === undefined) state.chatEpoch = 1;
    else if (typeof state.chatEpoch !== "number") throw new Error("Malformed session projection");
    if (state.epochStartTurn === undefined) state.epochStartTurn = "0001";
    else if (typeof state.epochStartTurn !== "string")
      throw new Error("Malformed session projection");
    // Absent on every session that was not imported; when present it must at least carry the
    // identity pair the import idempotency check reads.
    if (
      state.importedFrom !== undefined &&
      (typeof state.importedFrom !== "object" ||
        state.importedFrom === null ||
        typeof state.importedFrom.harness !== "string" ||
        typeof state.importedFrom.sourceSessionId !== "string")
    )
      throw new Error("Malformed session projection");
    if (verify) await this.verify(state);
    return state;
  }
  async resolve(query: string): Promise<SessionState> {
    const all = await this.list();
    const matches = all.filter(
      (s) => s.sessionId === query || s.name === query || s.sessionId.startsWith(query),
    );
    if (matches.length !== 1)
      throw new Error(
        matches.length ? `Ambiguous session: ${query}` : `Session not found: ${query}`,
      );
    return this.load(matches[0]!.sessionId);
  }
  /** The single chain reader: parses events.jsonl and proves every link before returning it. */
  private async readChain(
    id: string,
  ): Promise<{ events: ChainedEvent[]; head: string } | undefined> {
    let text: string;
    try {
      text = await readFile(join(this.dir(id), "events.jsonl"), "utf8");
    } catch {
      return undefined;
    }
    if (text && !text.endsWith("\n")) throw new Error("Event log has a trailing partial event");
    const events: ChainedEvent[] = [];
    let head = ZERO;
    for (const line of text.split("\n").filter(Boolean)) {
      const event = JSON.parse(line) as ChainedEvent;
      const { eventHash, ...body } = event;
      if (body.previousHash !== head || sha256(canonicalize(body)) !== eventHash)
        throw new Error("Event hash chain verification failed");
      head = eventHash;
      events.push(event);
    }
    return { events, head };
  }
  async verify(state: SessionState): Promise<void> {
    const chain = await this.readChain(state.sessionId);
    if (!chain) {
      if (state.lastEventHash !== ZERO) throw new Error("Projection references missing event log");
      return;
    }
    if (
      state.lastEventHash !== ZERO &&
      !chain.events.some((e) => e.eventHash === state.lastEventHash)
    )
      throw new Error("Projection hash is not present in verified event chain");
    if (chain.head !== state.lastEventHash)
      throw new Error("Projection is behind verified event evidence");
  }
  /**
   * `after` narrows to the events following that hash, then `limit` keeps the newest of what
   * remains: every caller wants the current tail, and returning the oldest would leave a long
   * session rendering its own beginning forever. The whole chain is verified before either
   * narrowing applies, so a window is never returned as if a partial chain had been proved.
   */
  async readEvents(id: string, options: ReadEventsOptions = {}): Promise<SessionEvent[]> {
    const chain = await this.readChain(id);
    if (!chain) return [];
    let events: SessionEvent[] = chain.events;
    if (options.after !== undefined) {
      const at = chain.events.findIndex((e) => e.eventHash === options.after);
      if (at < 0) throw new Error(`Event hash is not present in the chain: ${options.after}`);
      events = events.slice(at + 1);
    }
    return options.limit !== undefined && options.limit < events.length
      ? events.slice(events.length - options.limit)
      : events;
  }
  async artifact(id: string, name: string, data: string): Promise<void> {
    await writeFile(join(this.dir(id), "turns", this.plain(name)), data);
  }
  async readArtifact(id: string, name: string): Promise<string> {
    return readFile(join(this.dir(id), "turns", this.plain(name)), "utf8");
  }
  async inbox(id: string, name: string, data: string): Promise<void> {
    const dir = join(this.dir(id), "inbox");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, this.plain(name)), data);
  }
  async commit(state: SessionState, eventData: Record<string, unknown>): Promise<void> {
    const at = new Date().toISOString();
    const body = {
      ...eventData,
      at,
      sessionId: state.sessionId,
      previousHash: state.lastEventHash,
    };
    const eventHash = sha256(canonicalize(body));
    await appendFile(
      join(this.dir(state.sessionId), "events.jsonl"),
      `${JSON.stringify({ ...body, eventHash })}\n`,
    );
    state.lastEventHash = eventHash;
    state.updatedAt = at;
    const path = join(this.dir(state.sessionId), "state.json");
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`);
    await rename(tmp, path);
  }
}
