import type {
  ChatState,
  ClientCommand,
  ClientQuery,
  CommandResult,
  Notice,
  QueryResults,
} from "@webilot/app/contract";

/**
 * What the chat needs from wherever it runs. The browser talks to the host over HTTP and SSE;
 * the VS Code webview talks to the extension host, which forwards to the same host and handles a
 * few gestures natively. The chat itself never knows which.
 */
export type NativeAction =
  | "attachFiles"
  | "editSkills"
  | "pickSession"
  | "pickRepository"
  | "editTemplate"
  | "importSkill"
  | "openDiff";

export interface Draft {
  draft?: string;
  paste?: string;
}

export interface Platform {
  kind: "browser" | "vscode";
  command(command: ClientCommand): Promise<CommandResult>;
  query<K extends ClientQuery["type"]>(
    query: Extract<ClientQuery, { type: K }>,
  ): Promise<QueryResults[K]>;
  subscribe(onState: (state: ChatState) => void, onNotice: (notice: Notice) => void): void;
  writeClipboard(text: string): Promise<void>;
  readClipboard(): Promise<string>;
  load(): Draft;
  save(draft: Draft): void;
  /** True when the platform handled the gesture itself (a native picker or diff editor). */
  native(action: NativeAction, argument?: string): boolean;
  /** Gestures the platform cannot offer at all, so the chat hides them. */
  lacks: ReadonlySet<NativeAction>;
}

/* ── browser ─────────────────────────────────────────────────────────────────────────────── */

interface Fragment {
  token: string;
  repo: string;
}

/**
 * The token and repository arrive in the URL fragment, which never reaches a server log or a
 * Referer. They are kept in session storage so a reload works, and the fragment is then cleared
 * so the token is not left on screen or in history.
 */
function fragment(): Fragment {
  const params = new URLSearchParams(location.hash.slice(1));
  const token = params.get("t") ?? sessionStorage.getItem("webilot.token") ?? "";
  const repo = params.get("r") ?? sessionStorage.getItem("webilot.repo") ?? "";
  if (params.has("t")) {
    sessionStorage.setItem("webilot.token", token);
    if (repo) sessionStorage.setItem("webilot.repo", repo);
    history.replaceState(null, "", location.pathname);
  }
  return { token, repo };
}

export function browserPlatform(): Platform & {
  repo(): string;
  switchRepo(id: string): void;
  repos(): Promise<{ id: string; name: string; root: string }[]>;
  openRepo(path: string): Promise<{ id: string }>;
} {
  const held = fragment();
  let repo = held.repo;
  let source: EventSource | undefined;
  let listeners: [(state: ChatState) => void, (notice: Notice) => void] | undefined;
  const call = async (method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> => {
    const response = await fetch(path, {
      method,
      headers: {
        authorization: `Bearer ${held.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = (await response.json()) as unknown;
    if (!response.ok)
      throw new Error((value as { message?: string }).message ?? response.statusText);
    return value;
  };
  const connect = (): void => {
    source?.close();
    if (!repo || !listeners) return;
    const [onState, onNotice] = listeners;
    const stream = new EventSource(`/api/r/${repo}/events?t=${encodeURIComponent(held.token)}`);
    let transcript: ChatState["transcript"] = [];
    stream.addEventListener("state", (event) => {
      const next = JSON.parse((event as MessageEvent<string>).data) as ChatState;
      // An omitted transcript means "unchanged since the last frame on this stream".
      if (next.transcript) transcript = next.transcript;
      else next.transcript = transcript;
      onState(next);
    });
    stream.addEventListener("notice", (event) =>
      onNotice(JSON.parse((event as MessageEvent<string>).data)),
    );
    stream.addEventListener("bye", () => {
      stream.close();
      onNotice({ text: "The Webilot host stopped. Start it again and reload.", tone: "danger" });
    });
    source = stream;
  };
  const draftKey = (): string => `webilot.draft.${repo}`;
  return {
    kind: "browser",
    lacks: new Set<NativeAction>(["importSkill", "openDiff"]),
    command: (command) =>
      call("POST", `/api/r/${repo}/command`, { command }) as Promise<CommandResult>,
    query: (query) => call("POST", `/api/r/${repo}/query`, { query }) as never,
    subscribe(onState, onNotice) {
      listeners = [onState, onNotice];
      connect();
    },
    writeClipboard: (text) => navigator.clipboard.writeText(text),
    readClipboard: () => navigator.clipboard.readText(),
    load: () => JSON.parse(localStorage.getItem(draftKey()) ?? "{}") as Draft,
    save: (draft) => localStorage.setItem(draftKey(), JSON.stringify(draft)),
    native: () => false,
    repo: () => repo,
    switchRepo(id) {
      repo = id;
      sessionStorage.setItem("webilot.repo", id);
      connect();
    },
    repos: () => call("GET", "/api/repos") as Promise<{ id: string; name: string; root: string }[]>,
    openRepo: (path) => call("POST", "/api/repos/open", { path }) as Promise<{ id: string }>,
  };
}

/* ── VS Code webview ─────────────────────────────────────────────────────────────────────── */

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  getState(): Draft | undefined;
  setState(state: Draft): void;
};

/** Messages the extension host sends into the webview. */
export type ExtensionMessage =
  | { type: "state"; state: ChatState }
  | { type: "notice"; notice: Notice }
  | { type: "reply"; id: number; value?: unknown; error?: string };

export function vscodePlatform(): Platform {
  const api = acquireVsCodeApi();
  let next = 0;
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let listeners: [(state: ChatState) => void, (notice: Notice) => void] | undefined;
  window.addEventListener("message", (event: MessageEvent<ExtensionMessage>) => {
    const message = event.data;
    if (message.type === "reply") {
      const held = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error !== undefined) held?.reject(new Error(message.error));
      else held?.resolve(message.value);
    } else if (message.type === "state") listeners?.[0](message.state);
    else if (message.type === "notice") listeners?.[1](message.notice);
  });
  const ask = (kind: string, payload: unknown): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = ++next;
      waiting.set(id, { resolve, reject });
      api.postMessage({ type: kind, id, payload });
    });
  return {
    kind: "vscode",
    lacks: new Set(),
    command: (command) => ask("command", command) as Promise<CommandResult>,
    query: (query) => ask("query", query) as never,
    subscribe(onState, onNotice) {
      listeners = [onState, onNotice];
      api.postMessage({ type: "ready" });
    },
    writeClipboard: (text) => ask("writeClipboard", text).then(() => undefined),
    readClipboard: () => ask("readClipboard", null) as Promise<string>,
    load: () => api.getState() ?? {},
    save: (draft) => api.setState(draft),
    native(action, argument) {
      api.postMessage({ type: "native", action, argument });
      return true;
    },
  };
}
