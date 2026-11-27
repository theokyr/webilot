import { basename } from "node:path";
import { sha256 } from "@webilot/core";
import { resolveRepositoryPath } from "@webilot/infra";
import { ChatService, type ChatOptions } from "./chat.js";

export interface RepositoryEntry {
  id: string;
  root: string;
  name: string;
  superproject?: string;
}

/**
 * Every repository this host process serves, keyed by canonical root. One chat per repository,
 * shared by every client: two windows on the same repository see the same session instead of
 * fighting over its lock.
 */
export class Workspace {
  private readonly chats = new Map<string, Promise<ChatService>>();
  private readonly entries = new Map<string, RepositoryEntry>();

  constructor(private readonly options: ChatOptions = {}) {}

  static idFor(root: string): string {
    return sha256(root).slice(0, 12);
  }

  /** Resolves any path inside a repository to that repository's chat, opening it on first use. */
  async open(path: string): Promise<{ entry: RepositoryEntry; chat: ChatService }> {
    const resolved = await resolveRepositoryPath(path);
    if (!resolved) throw new Error(`Not inside a Git repository: ${path}`);
    const id = Workspace.idFor(resolved.root);
    const entry: RepositoryEntry = {
      id,
      root: resolved.root,
      name: basename(resolved.root),
      ...(resolved.superproject ? { superproject: resolved.superproject } : {}),
    };
    this.entries.set(id, entry);
    let chat = this.chats.get(id);
    if (!chat) {
      const created = new ChatService(id, resolved.root, this.options);
      chat = created.start().then(() => created);
      this.chats.set(id, chat);
    }
    return { entry, chat: await chat };
  }

  get(id: string): Promise<ChatService> | undefined {
    return this.chats.get(id);
  }

  list(): RepositoryEntry[] {
    return [...this.entries.values()];
  }

  async close(): Promise<void> {
    const chats = await Promise.allSettled(this.chats.values());
    await Promise.all(
      chats.flatMap((chat) => (chat.status === "fulfilled" ? [chat.value.close()] : [])),
    );
  }

  /** For exit handlers, which cannot wait. */
  releaseSync(chats: ChatService[]): void {
    for (const chat of chats) chat.releaseSync();
  }
}
