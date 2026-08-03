/**
 * The chat list: every session in this repository, newest first, with the one that is open marked.
 *
 * Switching is one click. The harness takes the next lock before releasing the current one, so
 * nothing here has to sequence that or explain it. The only lock the operator ever sees is one
 * another process left behind, and that one now has an action beside it instead of a shell command
 * they were expected to run themselves.
 */
import type { LockOwner, SessionListEntry } from "@webilot/server";
import { attempt, getJson, post } from "../api.js";
import { ago, clock, el, mount as fill, openModal } from "../dom.js";
import { notify, setNotice, snapshot, subscribe } from "../state.js";

/** A repaint key no render can produce, so the first pass always runs. */
const UNPAINTED = "unpainted";

let host: HTMLElement | null = null;
let sessions: SessionListEntry[] = [];
let listKey = UNPAINTED;
let sessionKey = UNPAINTED;
let query = "";

export async function loadSessions(): Promise<void> {
  const list = await attempt(() => getJson<SessionListEntry[]>("/api/sessions"));
  if (!list) return;
  sessions = list;
  listKey = UNPAINTED;
  notify();
}

/** Returns whether the server accepted it; a refusal has already reached the error banner. */
async function act(path: string, body: Record<string, unknown> = {}): Promise<boolean> {
  const result = await attempt(() => post(path, body));
  await loadSessions();
  return result !== undefined;
}

function nameModal(title: string, hint: string, run: (name: string) => Promise<unknown>): void {
  openModal((close) => {
    const input = el("input", {
      class: "input",
      placeholder: "name (optional)",
      spellcheck: false,
      autocomplete: "off",
    });
    const go = (): void => {
      close();
      void run(input.value.trim());
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") go();
    });
    return el(
      "div",
      { class: "stack" },
      el("h2", { class: "h3" }, title),
      el("p", { class: "hint" }, hint),
      input,
      el(
        "div",
        { class: "row right" },
        el("button", { class: "btn btn-ghost", type: "button", onClick: close }, "Cancel"),
        el("button", { class: "btn btn-primary", type: "button", onClick: go }, "Confirm"),
      ),
    );
  });
}

/**
 * Breaking another process's lock. The dialog states what is actually known — the recorded owner,
 * and whether a process with that identifier is running on this machine — and never turns silence
 * into reassurance: a lock recorded on another host cannot be probed from here at all.
 */
function unlockModal(entry: SessionListEntry, owner: LockOwner): void {
  const label = entry.name ?? entry.sessionId.slice(0, 8);
  openModal((close) =>
    el(
      "div",
      { class: "stack" },
      el("h2", { class: "h3" }, `Unlock “${label}”?`),
      el(
        "div",
        { class: "kv" },
        el("span", { class: "kv-key" }, "process"),
        el("span", { class: "kv-value num" }, String(owner.pid ?? "unrecorded")),
        el("span", { class: "kv-key" }, "host"),
        el("span", { class: "kv-value num" }, owner.hostname ?? "unrecorded"),
        el("span", { class: "kv-key" }, "held since"),
        el("span", { class: "kv-value num" }, owner.at ? clock(owner.at) : "unrecorded"),
      ),
      owner.live === true
        ? el(
            "div",
            { class: "banner banner-danger" },
            el("span", { class: "banner-title" }, "that process is running"),
            el(
              "span",
              { class: "banner-body" },
              "A process with this identifier exists on this machine right now. Unlocking would let a second writer into a session something is still writing to. Close that Webilot first.",
            ),
          )
        : el(
            "div",
            { class: "banner banner-warn" },
            el("span", { class: "banner-title" }, "the owner cannot be confirmed gone"),
            el(
              "span",
              { class: "banner-body" },
              owner.live === false
                ? "No process with this identifier is running here, so the lock is very likely stale. Identifiers are reused, so this is evidence rather than proof."
                : "This lock was recorded on another machine, and nothing here can tell whether that process is still alive. Check before you continue.",
            ),
          ),
      el(
        "p",
        { class: "hint" },
        "Unlocking removes the lock and nothing else. The session, its event log, and its turns are untouched, and it is not opened as a side effect.",
      ),
      el(
        "div",
        { class: "row right" },
        el("button", { class: "btn btn-ghost", type: "button", onClick: close }, "Cancel"),
        el(
          "button",
          {
            class: "btn btn-danger",
            type: "button",
            onClick: () => {
              close();
              void act("/api/sessions/unlock", { sessionId: entry.sessionId }).then((ok) => {
                if (ok) setNotice(`The lock on “${label}” was removed. You can open it now.`);
              });
            },
          },
          "Remove the lock",
        ),
      ),
    ),
  );
}

function lockNote(entry: SessionListEntry, owner: LockOwner): HTMLElement {
  return el(
    "div",
    { class: "lock" },
    el(
      "div",
      { class: "lock-owner num" },
      `open in ${owner.pid ?? "?"}@${owner.hostname ?? "?"}${owner.at ? ` since ${clock(owner.at)}` : ""}`,
    ),
    el(
      "div",
      { class: "row row-tight" },
      el(
        "button",
        {
          class: "btn btn-sm btn-ghost",
          type: "button",
          onClick: () => unlockModal(entry, owner),
        },
        "Unlock…",
      ),
      owner.live === true ? el("span", { class: "badge badge-danger" }, "still running") : null,
      owner.live === false ? el("span", { class: "badge badge-warn" }, "no such process") : null,
    ),
  );
}

function row(entry: SessionListEntry): HTMLElement {
  const label = entry.name ?? entry.sessionId.slice(0, 8);
  const stamp = entry.updatedAt ? `${ago(entry.updatedAt)} ago` : "";
  return el(
    "li",
    {
      class: `chat-item${entry.current ? " is-current" : ""}${entry.readable ? "" : " is-disabled"}`,
    },
    el(
      "button",
      {
        class: "chat-item-main",
        type: "button",
        disabled: entry.current || !entry.readable,
        title: entry.current ? "already open" : "open this chat",
        onClick: () => void act("/api/sessions/resume", { query: entry.sessionId }),
      },
      el(
        "span",
        { class: "chat-item-title" },
        el("span", { class: "trunc" }, label),
        entry.locked && !entry.current ? el("span", { class: "chat-item-lock" }, "◍") : null,
      ),
      // The task is the closest thing a session has to a chat's first line.
      entry.task
        ? el("span", { class: "chat-item-preview trunc" }, entry.task)
        : el("span", { class: "chat-item-preview dim" }, "Empty chat"),
      stamp ? el("span", { class: "chat-item-time num" }, stamp) : null,
    ),
    entry.readable ? null : el("div", { class: "field-error" }, entry.loadError ?? "unreadable"),
    entry.locked && !entry.current ? lockNote(entry, entry.locked) : null,
  );
}

function render(): void {
  if (!host) return;
  const open = snapshot()?.hasSession ?? false;
  const needle = query.trim().toLowerCase();
  const shown = needle
    ? sessions.filter((entry) =>
        `${entry.name ?? ""} ${entry.task ?? ""} ${entry.sessionId}`.toLowerCase().includes(needle),
      )
    : sessions;
  const key = JSON.stringify([shown, open, needle]);
  if (key === listKey) return;
  listKey = key;
  fill(
    host,
    el(
      "div",
      { class: "sidebar-actions" },
      el(
        "button",
        {
          class: "btn btn-primary btn-block",
          type: "button",
          onClick: () =>
            nameModal("New chat", "A fresh session in this repository.", (name) =>
              act("/api/sessions", name ? { name } : {}),
            ),
        },
        "＋ New chat",
      ),
    ),
    sessions.length > 6
      ? el("input", {
          class: "input input-sm",
          placeholder: "Search chats",
          value: query,
          spellcheck: false,
          autocomplete: "off",
          onInput: (event) => {
            query = (event.currentTarget as HTMLInputElement).value;
            listKey = UNPAINTED;
            notify();
          },
        })
      : null,
    shown.length
      ? el("ul", { class: "chat-list" }, ...shown.map(row))
      : el(
          "div",
          { class: "empty" },
          el("div", { class: "empty-title" }, sessions.length ? "No match" : "No chats yet"),
          el(
            "div",
            { class: "empty-hint" },
            sessions.length ? "Nothing here matches that." : "Start one above.",
          ),
        ),
    open
      ? el(
          "div",
          { class: "sidebar-foot" },
          el(
            "button",
            {
              class: "btn btn-ghost btn-sm",
              type: "button",
              title:
                "Copies the task, criteria, system prompt, template, selections, and skills into a new chat. History is not copied; use a handoff to continue this work elsewhere.",
              onClick: () =>
                nameModal(
                  "Fork this chat",
                  "Copies the setup — task, criteria, system prompt, template, files, skills. The conversation itself is not copied.",
                  (name) => act("/api/sessions/copy", name ? { name } : {}),
                ),
            },
            "Fork",
          ),
          el(
            "button",
            {
              class: "btn btn-ghost btn-sm",
              type: "button",
              onClick: () =>
                nameModal(
                  "Rename this chat",
                  "A local label. It never enters a request.",
                  (name) => (name ? act("/api/session/name", { name }) : Promise.resolve()),
                ),
            },
            "Rename",
          ),
          el("span", { class: "spacer" }),
          el(
            "button",
            {
              class: "btn btn-ghost btn-sm",
              type: "button",
              title: "Re-read the session directory",
              onClick: () => void loadSessions(),
            },
            "↻",
          ),
        )
      : null,
  );
}

/** Reload the listing whenever the open session changes underneath us. */
function sync(): void {
  const state = snapshot();
  const key = `${state?.hasSession ?? false}|${state?.session?.id ?? ""}|${state?.session?.name ?? ""}|${state?.task ?? ""}`;
  if (key === sessionKey) return;
  sessionKey = key;
  void loadSessions();
}

export function mount(container: HTMLElement): void {
  host = container;
  subscribe(() => {
    sync();
    render();
  });
  render();
  void loadSessions();
}
