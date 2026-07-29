import type { Health, LockOwner, SessionListEntry } from "@webilot/server";
import { attempt, getJson, post, setToken } from "./api.js";
import { ago, clock, el, mount, openModal, qs } from "./dom.js";
import {
  clearError,
  health,
  notify,
  setHealth,
  setPanel,
  snapshot,
  subscribe,
  ui,
  type Panel,
} from "./state.js";
import { connect, reconnect, reload, retryIn, streamDetail } from "./stream.js";

/** The contract every `src/view/<name>.ts` module implements. */
export interface ViewModule {
  /** Called once with the region it owns. The view subscribes and repaints that region itself. */
  mount(host: HTMLElement): void;
}

const VIEWS: ReadonlyArray<readonly [string, string]> = [
  ["./view/turns.js", "rail-turns"],
  ["./view/timeline.js", "timeline"],
  ["./view/builder.js", "panel-prompt"],
  ["./view/patch.js", "panel-patch"],
  ["./view/asks.js", "panel-asks"],
  ["./view/events.js", "panel-events"],
  ["./view/handoff.js", "panel-handoff"],
  ["./view/dock.js", "dock"],
];
const PANELS: readonly Panel[] = ["prompt", "patch", "asks", "events", "handoff"];
const TOKEN_KEY = "webilot.token";

/** A repaint key no render can produce, so the first pass always runs. Real keys carry a `|`. */
const UNPAINTED = "unpainted";

let sessions: SessionListEntry[] = [];
let sessionKey = UNPAINTED;
let railKey = UNPAINTED;

/**
 * The token arrives in the URL fragment, which the browser never sends to the server, never puts
 * in a Referer, and never writes to a proxy log. It is taken out of the address bar immediately so
 * a screenshot or a shoulder does not carry it, and mirrored into sessionStorage — per tab, gone
 * when the tab closes — so a reload does not need the operator to find the original URL again.
 */
function bootToken(): string {
  const supplied = new URLSearchParams(location.hash.replace(/^#/, "")).get("t");
  if (supplied) {
    history.replaceState(null, "", location.pathname + location.search);
    try {
      sessionStorage.setItem(TOKEN_KEY, supplied);
    } catch {
      /* a private window may refuse storage; the in-memory copy still works for this page */
    }
    return supplied;
  }
  try {
    return sessionStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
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

function confirmModal(
  title: string,
  body: string,
  label: string,
  run: () => Promise<unknown>,
): void {
  openModal((close) =>
    el(
      "div",
      { class: "stack" },
      el("h2", { class: "h3" }, title),
      el("p", { class: "hint" }, body),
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
              void run();
            },
          },
          label,
        ),
      ),
    ),
  );
}

async function loadSessions(): Promise<void> {
  const list = await attempt(() => getJson<SessionListEntry[]>("/api/sessions"));
  if (!list) return;
  sessions = list;
  notify();
}

async function sessionAction(path: string, body: Record<string, unknown>): Promise<void> {
  await attempt(() => post(path, body));
  await loadSessions();
}

function lockNote(owner: LockOwner): HTMLElement {
  return el(
    "div",
    { class: "lock" },
    el(
      "div",
      { class: "lock-owner num" },
      `held by ${owner.pid ?? "?"}@${owner.hostname ?? "?"}${owner.at ? ` since ${clock(owner.at)}` : ""}`,
    ),
    el("div", { class: "lock-hint" }, "There is no unlock action. Remove a dead lock by hand:"),
    el("code", { class: "code select-all" }, `rm -r ${owner.path}`),
  );
}

function sessionRow(entry: SessionListEntry): HTMLElement {
  const label = entry.name ?? entry.sessionId.slice(0, 8);
  return el(
    "li",
    {
      class: `list-item${entry.current ? " is-selected" : ""}${entry.readable ? "" : " is-disabled"}`,
    },
    el(
      "div",
      { class: "row row-tight" },
      el(
        "button",
        {
          class: "list-item-title",
          type: "button",
          disabled: entry.current || !entry.readable,
          title: entry.current ? "already open" : "resume this session",
          onClick: () => void sessionAction("/api/sessions/resume", { query: entry.sessionId }),
        },
        label,
      ),
      entry.current ? el("span", { class: "badge badge-ok" }, "current") : null,
      entry.locked ? el("span", { class: "badge badge-stale" }, "locked") : null,
      entry.readable ? null : el("span", { class: "badge badge-danger" }, "unreadable"),
    ),
    entry.task ? el("div", { class: "list-item-meta trunc" }, entry.task) : null,
    el(
      "div",
      { class: "list-item-meta num" },
      `${entry.sessionId.slice(0, 8)} · next turn ${entry.nextTurn ?? "?"} · ${entry.openTurns ?? 0} open`,
    ),
    entry.loadError ? el("div", { class: "field-error" }, entry.loadError) : null,
    entry.locked ? lockNote(entry.locked) : null,
  );
}

function renderSessions(): void {
  const open = snapshot()?.hasSession ?? false;
  const key = JSON.stringify([sessions, open]);
  if (key === railKey) return;
  railKey = key;
  mount(
    qs("#rail-sessions"),
    el(
      "div",
      { class: "row row-tight rail-actions" },
      el(
        "button",
        {
          class: "btn btn-primary btn-sm",
          type: "button",
          onClick: () =>
            nameModal("New session", "A fresh durable session in this repository.", (name) =>
              sessionAction("/api/sessions", name ? { name } : {}),
            ),
        },
        "New",
      ),
      el(
        "button",
        {
          class: "btn btn-ghost btn-sm",
          type: "button",
          disabled: !open,
          title: "Fork the task and selections into a new session. History is not carried over.",
          onClick: () =>
            nameModal(
              "Fork session",
              "Copies the task, criteria, system prompt, template, selections, and skills. Turn history is not copied; use a handoff to continue this work in a new web chat.",
              (name) => sessionAction("/api/sessions/copy", name ? { name } : {}),
            ),
        },
        "Fork",
      ),
      el(
        "button",
        {
          class: "btn btn-ghost btn-sm",
          type: "button",
          disabled: !open,
          onClick: () =>
            nameModal("Rename session", "Local label only; it never enters an envelope.", (name) =>
              name ? sessionAction("/api/session/name", { name }) : Promise.resolve(),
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
        "Refresh",
      ),
    ),
    sessions.length
      ? el("ul", { class: "list rail-list" }, ...sessions.map(sessionRow))
      : el(
          "div",
          { class: "empty" },
          el("div", { class: "empty-title" }, "No sessions yet"),
          el("div", { class: "empty-hint" }, "Starting the server created none on purpose."),
        ),
    sessions.length
      ? el(
          "p",
          { class: "hint" },
          "This listing is not chain-verified; opening a session verifies its event log.",
        )
      : null,
  );
}

function connectionChip(): HTMLElement {
  const live = ui.connection === "live";
  return el(
    "span",
    {
      class: `conn is-${ui.connection}`,
      title: streamDetail() || "the event stream is connected",
    },
    el("span", { class: "conn-dot" }),
    el("span", null, live ? "live" : ui.connection),
    live || !ui.contactedAt ? null : el("span", { class: "num dim" }, `${ago(ui.contactedAt)} ago`),
  );
}

function renderTopbar(): void {
  const state = snapshot();
  const facts = health();
  const dirty = state?.repo.dirty ?? facts?.dirty ?? false;
  mount(
    qs("#topbar"),
    el(
      "div",
      { class: "brand" },
      el("span", { class: "brand-mark" }, "◆"),
      el("span", { class: "brand-name" }, "webilot"),
    ),
    el(
      "div",
      { class: "row row-tight" },
      el("span", { class: "mono strong" }, state?.repo.name ?? facts?.repoName ?? "—"),
      el("span", { class: "pill pill-muted mono" }, state?.repo.branch ?? facts?.branch ?? "—"),
      dirty ? el("span", { class: "pill pill-warn" }, "dirty worktree") : null,
    ),
    el("span", { class: "spacer" }),
    state?.session
      ? el(
          "div",
          { class: "row row-tight" },
          el("span", { class: "label" }, "session"),
          el("span", { class: "strong" }, state.session.name ?? state.session.id.slice(0, 8)),
          el(
            "span",
            { class: "pill pill-info num" },
            `chat #${state.session.chatEpoch} · since ${state.session.epochStartTurn}`,
          ),
          el(
            "span",
            { class: "pill pill-muted num" },
            `next ${String(state.nextTurn).padStart(4, "0")}`,
          ),
        )
      : el("span", { class: "pill pill-warn" }, "no session"),
    facts?.commandsEnabled
      ? el(
          "span",
          {
            class: "badge badge-danger",
            title: "Webilot does not sandbox. An approved command runs with your privileges.",
          },
          "commands enabled",
        )
      : null,
    el(
      "button",
      {
        class: "btn btn-ghost btn-sm",
        type: "button",
        disabled: !facts,
        onClick: () =>
          confirmModal(
            "Shut the server down",
            "The console stops, the session lock is released, and this page goes offline.",
            "Shut down",
            () => attempt(() => post("/api/shutdown")),
          ),
      },
      "Shutdown",
    ),
    connectionChip(),
  );
  qs<HTMLElement>("#busy").hidden = !(ui.busy > 0 || (state?.busy ?? false));
}

function banner(kind: string, title: string, ...rest: (Node | string | null)[]): HTMLElement {
  return el(
    "div",
    { class: `banner banner-${kind}`, role: "status" },
    el("span", { class: "banner-title" }, title),
    ...rest,
  );
}

function renderTray(): void {
  const state = snapshot();
  const failure = ui.error;
  const wait = retryIn();
  mount(
    qs("#tray"),
    ui.connection === "live"
      ? null
      : banner(
          ui.connection === "offline" ? "danger" : "warn",
          "The live stream is not connected",
          el(
            "span",
            { class: "banner-body" },
            `${streamDetail() || "no detail"}. This view may be stale${
              ui.contactedAt ? ` — last update ${ago(ui.contactedAt)} ago` : ""
            }${wait ? `; retrying in ${Math.ceil(wait / 1000)}s` : ""}.`,
          ),
          el(
            "button",
            { class: "btn btn-sm btn-ghost", type: "button", onClick: () => reconnect() },
            "Reconnect now",
          ),
        ),
    failure
      ? banner(
          failure.code === "stale" ? "warn" : "danger",
          failure.code,
          // The server's own sentence, verbatim. It names the boundary that refused.
          el("span", { class: "banner-body" }, failure.message),
          el(
            "button",
            {
              class: "btn btn-sm btn-ghost",
              type: "button",
              aria: { label: "Dismiss this error" },
              onClick: () => clearError(),
            },
            "Dismiss",
          ),
        )
      : null,
    ui.notice ? banner("info", "note", el("span", { class: "banner-body" }, ui.notice)) : null,
    state && !state.hasSession
      ? banner(
          "info",
          "No session is open",
          el(
            "span",
            { class: "banner-body" },
            "Starting the server locks nothing. Create or resume a session in the left rail before building a request.",
          ),
        )
      : null,
  );
}

function renderPanels(): void {
  const state = snapshot();
  const pending = state?.asks.filter((ask) => ask.status === "pending").length ?? 0;
  const counts: Record<Panel, string> = {
    prompt: "",
    patch: state?.patchReview ? String(state.patchReview.paths.length) : "",
    asks: pending ? String(pending) : "",
    events: "",
    handoff: state?.handoffArmed ? "armed" : "",
  };
  for (const panel of PANELS) {
    const tab = qs<HTMLButtonElement>(`.tab[data-panel="${panel}"]`);
    const active = ui.panel === panel;
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
    tab.dataset.count = counts[panel];
    const label = panel[0]!.toUpperCase() + panel.slice(1);
    tab.setAttribute("aria-label", counts[panel] ? `${label}, ${counts[panel]}` : label);
    qs<HTMLElement>(`#panel-${panel}`).hidden = !active;
  }
}

function syncSessions(): void {
  const state = snapshot();
  const key = `${state?.hasSession ?? false}|${state?.session?.id ?? ""}|${state?.session?.name ?? ""}`;
  if (key === sessionKey) return;
  sessionKey = key;
  void loadSessions();
}

function paint(): void {
  renderTopbar();
  renderTray();
  renderPanels();
  renderSessions();
  syncSessions();
}

/**
 * Each region is loaded independently and a failure is reported in the region itself. A view that
 * is absent or broken must not take the shell down with it: the operator still needs the session
 * rail, the connection state, and every other region that did load.
 */
async function loadViews(): Promise<void> {
  await Promise.all(
    VIEWS.map(async ([specifier, id]) => {
      const host = document.getElementById(id);
      if (!host) return;
      try {
        const module = (await import(specifier)) as Partial<ViewModule>;
        if (typeof module.mount !== "function")
          throw new Error("the module exports no mount(host)");
        module.mount(host);
      } catch (cause) {
        mount(
          host,
          el(
            "div",
            { class: "empty" },
            el("div", { class: "empty-title" }, "This region did not load"),
            el("div", { class: "empty-hint mono" }, `${specifier}: ${String(cause)}`),
          ),
        );
      }
    }),
  );
}

function wireTabs(): void {
  for (const tab of document.querySelectorAll<HTMLButtonElement>(".tab[data-panel]")) {
    const panel = tab.dataset.panel as Panel | undefined;
    if (!panel || !PANELS.includes(panel))
      throw new Error(`The inspector declares an unknown panel: ${String(panel)}`);
    const activate = (next: Panel): void => {
      setPanel(next);
      qs<HTMLButtonElement>(`.tab[data-panel="${next}"]`).focus();
    };
    tab.addEventListener("click", () => activate(panel));
    tab.addEventListener("keydown", (event) => {
      const index = PANELS.indexOf(panel);
      let next: Panel | undefined;
      if (event.key === "ArrowRight") next = PANELS[(index + 1) % PANELS.length];
      else if (event.key === "ArrowLeft")
        next = PANELS[(index - 1 + PANELS.length) % PANELS.length];
      else if (event.key === "Home") next = PANELS[0];
      else if (event.key === "End") next = PANELS.at(-1);
      if (!next) return;
      event.preventDefault();
      activate(next);
    });
  }
}

async function boot(): Promise<void> {
  wireTabs();
  subscribe(paint);
  const token = bootToken();
  setToken(token);
  if (!token) {
    paint();
    mount(
      qs("#tray"),
      banner(
        "danger",
        "No access token",
        el(
          "span",
          { class: "banner-body" },
          "Open the exact URL the server printed, including the #t= fragment. The token is never stored on disk and cannot be recovered from this page.",
        ),
      ),
    );
    return;
  }
  const facts = await attempt(() => getJson<Health>("/api/health"));
  if (!facts) {
    paint();
    return;
  }
  setHealth(facts);
  await reload();
  connect();
  await loadViews();
  paint();
}

void boot();
