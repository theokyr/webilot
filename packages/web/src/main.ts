import type { Health } from "@webilot/server";
import { attempt, getJson, post, setToken } from "./api.js";
import { ago, el, mount, openModal, qs } from "./dom.js";
import {
  clearError,
  health,
  setDrawer,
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

/**
 * The shell owns the chrome and nothing else: the chat list, the header, the banners, and which
 * detail panel the drawer is showing. Every other region loads itself.
 */
const VIEWS: ReadonlyArray<readonly [string, string]> = [
  ["./view/sessions.js", "sidebar-sessions"],
  ["./view/timeline.js", "timeline"],
  ["./view/composer.js", "composer"],
  ["./view/builder.js", "panel-prompt"],
  ["./view/patch.js", "panel-patch"],
  ["./view/asks.js", "panel-asks"],
  ["./view/turns.js", "panel-turns"],
  ["./view/events.js", "panel-events"],
  ["./view/handoff.js", "panel-handoff"],
];
const PANELS: readonly Panel[] = ["prompt", "patch", "asks", "turns", "events", "handoff"];
const LABELS: Record<Panel, string> = {
  prompt: "Setup",
  patch: "Patch",
  asks: "Asks",
  turns: "Turns",
  events: "Activity",
  handoff: "Handoff",
};
const TOKEN_KEY = "webilot.token";

/** A repaint key no render can produce, so the first pass always runs. Real keys carry a `|`. */
const UNPAINTED = "unpainted";

let topbarKey = UNPAINTED;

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

function connectionChip(): HTMLElement {
  const live = ui.connection === "live";
  return el(
    "span",
    {
      class: `conn is-${ui.connection}`,
      title: streamDetail() || "the event stream is connected",
    },
    el("span", { class: "conn-dot" }),
    live ? null : el("span", null, ui.connection),
    live || !ui.contactedAt ? null : el("span", { class: "num dim" }, `${ago(ui.contactedAt)} ago`),
  );
}

/**
 * Only what the operator needs while they are typing: which repository this is, which chat is
 * open, and anything that would change what a send means. Counters that belong to the harness's
 * bookkeeping live in the drawer.
 */
function renderTopbar(): void {
  const state = snapshot();
  const facts = health();
  const dirty = state?.repo.dirty ?? facts?.dirty ?? false;
  const pending = state?.asks.filter((ask) => ask.status === "pending").length ?? 0;
  const patch = state?.patchReview?.paths.length ?? 0;
  // Ahead of the repaint key: the progress bar changes far more often than the row around it,
  // and behind the key it would latch on at the first in-flight call and never clear.
  qs<HTMLElement>("#busy").hidden = !(ui.busy > 0 || (state?.busy ?? false));
  const key = JSON.stringify([
    state?.repo.name ?? facts?.repoName ?? "",
    state?.repo.branch ?? facts?.branch ?? "",
    dirty,
    state?.session?.name ?? state?.session?.id ?? "",
    facts?.commandsEnabled ?? false,
    pending,
    patch,
    ui.connection,
    ui.contactedAt,
    Boolean(facts),
  ]);
  if (key === topbarKey) return;
  topbarKey = key;
  mount(
    qs("#topbar"),
    state?.session
      ? el(
          "span",
          { class: "topbar-title trunc" },
          state.session.name ?? `Chat ${state.session.id.slice(0, 8)}`,
        )
      : el("span", { class: "topbar-title dim" }, "No chat open"),
    el("span", { class: "spacer" }),
    el("span", { class: "mono dim" }, state?.repo.name ?? facts?.repoName ?? "—"),
    el("span", { class: "pill pill-muted mono" }, state?.repo.branch ?? facts?.branch ?? "—"),
    dirty ? el("span", { class: "pill pill-warn" }, "uncommitted changes") : null,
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
    // Two shortcuts into the drawer, shown only when there is something behind them.
    patch
      ? el(
          "button",
          {
            class: "btn btn-sm btn-primary",
            type: "button",
            onClick: () => setPanel("patch"),
          },
          `Review patch · ${patch}`,
        )
      : null,
    pending
      ? el(
          "button",
          { class: "btn btn-sm", type: "button", onClick: () => setPanel("asks") },
          `Asks · ${pending}`,
        )
      : null,
    el(
      "button",
      {
        class: "btn btn-sm btn-ghost",
        type: "button",
        aria: { expanded: String(ui.drawerOpen) },
        onClick: () => setDrawer(!ui.drawerOpen),
      },
      ui.drawerOpen ? "Hide details" : "Details",
    ),
    el(
      "button",
      {
        class: "btn btn-sm btn-ghost",
        type: "button",
        disabled: !facts,
        title: "Stop the local server",
        onClick: () =>
          confirmModal(
            "Shut the server down",
            "The console stops, the open chat is unlocked, and this page goes offline.",
            "Shut down",
            () => attempt(() => post("/api/shutdown")),
          ),
      },
      "Quit",
    ),
    connectionChip(),
  );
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
          "Not connected to the local server",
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
  );
}

function renderDrawer(): void {
  const state = snapshot();
  const pending = state?.asks.filter((ask) => ask.status === "pending").length ?? 0;
  const counts: Record<Panel, string> = {
    prompt: "",
    patch: state?.patchReview ? String(state.patchReview.paths.length) : "",
    asks: pending ? String(pending) : "",
    turns: state?.openTurns.length ? String(state.openTurns.length) : "",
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
    tab.setAttribute(
      "aria-label",
      counts[panel] ? `${LABELS[panel]}, ${counts[panel]}` : LABELS[panel],
    );
    qs<HTMLElement>(`#panel-${panel}`).hidden = !active;
  }
  qs<HTMLElement>("#drawer").hidden = !ui.drawerOpen;
  qs<HTMLElement>("#app").dataset.drawer = ui.drawerOpen ? "open" : "closed";
}

function paint(): void {
  renderTopbar();
  renderTray();
  renderDrawer();
}

/**
 * Each region is loaded independently and a failure is reported in the region itself. A view that
 * is absent or broken must not take the shell down with it: the operator still needs the chat
 * list, the connection state, and every other region that did load.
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
      throw new Error(`The drawer declares an unknown panel: ${String(panel)}`);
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
  qs<HTMLButtonElement>("#drawer-close").addEventListener("click", () => setDrawer(false));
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
