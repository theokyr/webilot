import { resolve } from "node:path";
import { Engine, type EngineOptions } from "@webilot/core";
import { fileContext } from "./file-context.js";
import { gitRepository, inspectRepository } from "./git-repository.js";
import { SessionStore } from "./session-store.js";

export interface CreateWebilotOptions extends EngineOptions {
  sessionName?: string;
  /** Default true. False inspects the repository without creating or locking a session. */
  open?: boolean;
  /** Sessions home; defaults to WEBILOT_HOME or ~/.webilot. */
  home?: string;
}

/** Inspect the repository and return the UI-independent application service. */
export async function createWebilot(
  repositoryPath: string,
  options: CreateWebilotOptions = {},
): Promise<Engine> {
  const repository = await inspectRepository(resolve(repositoryPath));
  const store = new SessionStore(repository.root, options.home);
  // Sessions used to live in the repository. Moving them is a startup step rather than an
  // operator chore, because every other path here assumes one home for a project's sessions.
  const moved = await store.migrateLegacySessions();
  if (moved.length)
    process.stderr.write(
      `webilot: moved ${moved.length} session${moved.length === 1 ? "" : "s"} out of ${repository.root}/.webilot into ${store.base}\n`,
    );
  const engine = new Engine(repository.root, store, gitRepository, fileContext, options);
  if (options.open !== false) await engine.open(undefined, options.sessionName);
  return engine;
}
