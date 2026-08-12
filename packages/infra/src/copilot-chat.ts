/**
 * GitHub Copilot Chat (VS Code) as a chat-migration source.
 *
 * Copilot Chat persists one file per conversation under each VS Code profile's workspace
 * storage: `<config>/User/workspaceStorage/<hash>/chatSessions/`, where `workspace.json` beside
 * `chatSessions/` names the workspace folder the storage belongs to. Two formats exist. The
 * older one is a single JSON object. The newer one is a JSONL op log: line kind 0 carries a full
 * snapshot, kind 1 sets a value at a key path, kind 2 appends items to an array at a key path.
 * Both are read here; an op kind or a response part this reader does not recognize is dropped or
 * reduced to a named omission, never guessed at.
 *
 * Conversations under `globalStorage/emptyWindowChatSessions/` belong to no workspace, so they
 * are never attributable to a repository and are not discovered.
 */
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ChatMigrationSource,
  ForeignChatSession,
  ForeignPart,
  ForeignTurn,
} from "@webilot/core";

type Dict = Record<string, unknown>;
const isDict = (value: unknown): value is Dict =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The User directories the installed VS Code variants keep profiles in, per platform. */
export function copilotUserDirs(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string[] {
  const products = ["Code", "Code - Insiders", "Code - OSS", "VSCodium"];
  const base =
    platform === "darwin"
      ? join(home, "Library", "Application Support")
      : platform === "win32"
        ? (env.APPDATA ?? join(home, "AppData", "Roaming"))
        : (env.XDG_CONFIG_HOME ?? join(home, ".config"));
  return products.map((product) => join(base, product, "User"));
}

/**
 * Replays a JSONL op log into the latest session object. A later full snapshot supersedes the
 * ops before it; an op whose path does not resolve is skipped rather than materialized.
 */
export function applyCopilotOps(lines: string[]): Dict | undefined {
  let session: Dict | undefined;
  for (const line of lines) {
    if (!line.trim()) continue;
    let op: unknown;
    try {
      op = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isDict(op)) continue;
    if (op.kind === 0) {
      if (isDict(op.v)) session = op.v;
      continue;
    }
    if (!session || !Array.isArray(op.k)) continue;
    const path = op.k as unknown[];
    let target: unknown = session;
    for (const key of path.slice(0, -1)) {
      if (Array.isArray(target) && typeof key === "number") target = target[key];
      else if (isDict(target) && typeof key === "string") target = target[key];
      else target = undefined;
    }
    const last = path.at(-1);
    if (op.kind === 1) {
      if (Array.isArray(target) && typeof last === "number") target[last] = op.v;
      else if (isDict(target) && typeof last === "string") target[last] = op.v;
    } else if (op.kind === 2) {
      const array =
        Array.isArray(target) && typeof last === "number"
          ? target[last]
          : isDict(target) && typeof last === "string"
            ? target[last]
            : undefined;
      if (Array.isArray(array) && Array.isArray(op.v)) array.push(...(op.v as unknown[]));
    }
    // Any other op kind is a format this reader does not know; dropping it loses at most the
    // newest edits, never invents content.
  }
  return session;
}

/** One session file, either format, to the raw session object — or nothing if unreadable. */
export function parseCopilotSessionFile(name: string, content: string): Dict | undefined {
  try {
    if (name.endsWith(".jsonl")) return applyCopilotOps(content.split("\n"));
    const parsed: unknown = JSON.parse(content);
    return isDict(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;
const uriBasename = (value: unknown): string | undefined => {
  if (!isDict(value)) return undefined;
  const path = str(value.path) ?? str(value.fsPath);
  return path ? basename(path) : undefined;
};

/** Response part kinds that are progress plumbing with no conversational content at all. */
const NOISE_KINDS = new Set([
  "progressMessage",
  "progressTask",
  "progressTaskSerialized",
  "mcpServersStarting",
  "undoStop",
  "codeblockUri",
  "prepareToolInvocation",
  "command",
  "references",
  "markdownVuln",
  "codeCitations",
]);

/** One serialized response part to the neutral model; undefined drops pure plumbing. */
function foreignPart(part: unknown): ForeignPart | undefined {
  if (!isDict(part)) return undefined;
  const kind = str(part.kind);
  if (!kind) {
    // The oldest serialization wrote markdown replies as bare `{ value }` objects.
    const value = str(part.value);
    return value ? { kind: "prose", text: value } : undefined;
  }
  if (kind === "markdownContent") {
    const text = isDict(part.content) ? str(part.content.value) : str(part.value);
    return text ? { kind: "prose", text } : undefined;
  }
  if (kind === "inlineReference") {
    const name =
      str(part.name) ??
      (isDict(part.inlineReference)
        ? (str(part.inlineReference.name) ??
          uriBasename(part.inlineReference.uri) ??
          uriBasename(part.inlineReference))
        : uriBasename(part.uri));
    return name
      ? { kind: "prose", text: `\`${name}\`` }
      : { kind: "omitted", label: "an inline reference" };
  }
  if (kind === "thinking") return { kind: "omitted", label: "a reasoning trace" };
  if (kind === "toolInvocationSerialized" || kind === "toolInvocation") {
    const tool = str(part.toolId);
    return { kind: "omitted", label: tool ? `a tool call (${tool})` : "a tool call" };
  }
  if (kind === "textEditGroup") {
    const file = uriBasename(part.uri);
    return { kind: "omitted", label: file ? `file edits to ${file}` : "file edits" };
  }
  if (kind === "confirmation") return { kind: "omitted", label: "a confirmation prompt" };
  if (NOISE_KINDS.has(kind)) return undefined;
  return { kind: "omitted", label: `unsupported content (${kind})` };
}

const isoOf = (value: unknown): string | undefined =>
  typeof value === "number" && Number.isFinite(value) ? new Date(value).toISOString() : undefined;

function foreignTurn(request: unknown): ForeignTurn | undefined {
  if (!isDict(request)) return undefined;
  const message = request.message;
  const userText = isDict(message) ? (str(message.text) ?? "") : (str(message) ?? "");
  const parts: ForeignPart[] = [];
  for (const raw of Array.isArray(request.response) ? request.response : []) {
    const part = foreignPart(raw);
    if (!part) continue;
    const previous = parts.at(-1);
    // Markdown arrives as stream chunks; adjacent prose is one passage, joined byte-for-byte.
    if (part.kind === "prose" && previous?.kind === "prose") previous.text += part.text;
    else parts.push(part);
  }
  for (const variable of isDict(request.variableData) &&
  Array.isArray(request.variableData.variables)
    ? request.variableData.variables
    : [])
    if (isDict(variable) && (variable.kind === "image" || variable.isImage === true))
      parts.push({ kind: "omitted", label: "an attached image" });
  const result = isDict(request.result) ? request.result : undefined;
  const errorDetails = result && isDict(result.errorDetails) ? result.errorDetails : undefined;
  if (request.isCanceledRequest === true || errorDetails?.responseIsIncomplete === true)
    parts.push({ kind: "omitted", label: "a response the source marked incomplete or canceled" });
  const turn: ForeignTurn = { userText, parts };
  const at = isoOf(request.timestamp);
  return at ? { ...turn, at } : turn;
}

/** The raw session object to the neutral model. Nothing here throws on a foreign shape. */
export function toForeignChatSession(
  raw: Dict,
  sourcePath: string,
  harness: string,
): ForeignChatSession {
  const turns: ForeignTurn[] = [];
  for (const request of Array.isArray(raw.requests) ? raw.requests : []) {
    const turn = foreignTurn(request);
    if (turn) turns.push(turn);
  }
  const title = str(raw.customTitle);
  const createdAt = isoOf(raw.creationDate);
  return {
    harness,
    sourceSessionId: str(raw.sessionId) ?? basename(sourcePath).replace(/\.jsonl?$/, ""),
    sourcePath,
    ...(title ? { title } : {}),
    ...(createdAt ? { createdAt } : {}),
    turns,
  };
}

export interface CopilotChatSourceOptions {
  /** Overrides the per-platform VS Code profile directories; used by tests. */
  userDirs?: string[];
}

export class CopilotChatSource implements ChatMigrationSource {
  readonly harness = "vscode-copilot";
  readonly label = "GitHub Copilot Chat";
  private readonly userDirs: string[];
  constructor(options: CopilotChatSourceOptions = {}) {
    this.userDirs = options.userDirs ?? copilotUserDirs();
  }
  /**
   * A workspace matches when its folder is the repository root or inside it. A workspace that
   * contains the repository from above is not attributed: its conversations could concern any
   * repository under it.
   */
  private matches(folder: string, root: string): boolean {
    return folder === root || folder.startsWith(root + sep);
  }
  private async workspaceFolder(storageDir: string): Promise<string | undefined> {
    try {
      const meta: unknown = JSON.parse(await readFile(join(storageDir, "workspace.json"), "utf8"));
      if (!isDict(meta)) return undefined;
      const folder = str(meta.folder);
      // A `workspace` key names a .code-workspace file whose member folders are not resolved
      // here; those conversations stay unattributed rather than guessed at.
      if (!folder) return undefined;
      return resolve(folder.startsWith("file:") ? fileURLToPath(folder) : folder);
    } catch {
      return undefined;
    }
  }
  async discover(repositoryRoot: string): Promise<ForeignChatSession[]> {
    const root = resolve(repositoryRoot);
    const sessions: ForeignChatSession[] = [];
    for (const userDir of this.userDirs) {
      const storageBase = join(userDir, "workspaceStorage");
      let hashes: string[];
      try {
        hashes = await readdir(storageBase);
      } catch {
        continue;
      }
      for (const hash of hashes) {
        const storageDir = join(storageBase, hash);
        const folder = await this.workspaceFolder(storageDir);
        if (!folder || !this.matches(folder, root)) continue;
        const chatDir = join(storageDir, "chatSessions");
        let names: string[];
        try {
          names = await readdir(chatDir);
        } catch {
          continue;
        }
        for (const name of names) {
          if (!/\.jsonl?$/.test(name)) continue;
          const sourcePath = join(chatDir, name);
          let content: string;
          try {
            content = await readFile(sourcePath, "utf8");
          } catch {
            continue;
          }
          const raw = parseCopilotSessionFile(name, content);
          if (raw) sessions.push(toForeignChatSession(raw, sourcePath, this.harness));
        }
      }
    }
    return sessions.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
  }
}
