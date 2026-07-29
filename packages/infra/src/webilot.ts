import { resolve } from "node:path";
import { Engine, type EngineOptions } from "@webilot/core";
import { fileContext } from "./file-context.js";
import { gitRepository, inspectRepository } from "./git-repository.js";
import { SessionStore } from "./session-store.js";

export interface CreateWebilotOptions extends EngineOptions {
  sessionName?: string;
  /** Default true. False inspects the repository without creating or locking a session. */
  open?: boolean;
}

/** Inspect the repository and return the UI-independent application service. */
export async function createWebilot(
  repositoryPath: string,
  options: CreateWebilotOptions = {},
): Promise<Engine> {
  const repository = await inspectRepository(resolve(repositoryPath));
  const store = new SessionStore(repository.root);
  const engine = new Engine(repository.root, store, gitRepository, fileContext, options);
  if (options.open !== false) await engine.open(undefined, options.sessionName);
  return engine;
}
