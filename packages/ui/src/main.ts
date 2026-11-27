/**
 * The sidebar chat. One transcript, one composer, and nothing that decides anything: every
 * gesture posts a command to the extension host, and everything shown arrives in a ChatState.
 *
 * Model-authored strings arrive flagged `untrusted` and are rendered through textContent, as
 * text, always — this file never assigns innerHTML.
 */
import type {
  ActionCardView,
  ActionRowView,
  ChatState,
  HostMessage,
  ModelTurnView,
  OperatorTurnView,
  TurnView,
  WebviewCommand,
} from "../protocol.js";
import { renderMarkdown } from "./markdown.js";

declare function acquireVsCodeApi(): {
  postMessage(message: WebviewCommand): void;
  getState(): { draft?: string; paste?: string } | undefined;
  setState(state: { draft?: string; paste?: string }): void;
};

const vscode = acquireVsCodeApi();
const post = (message: WebviewCommand): void => vscode.postMessage(message);

/* ── tiny dom helper ─────────────────────────────────────────────────────────────────────── */

type Child = Node | string | null | undefined | Child[];
interface Attrs {
  class?: string;
  title?: string;
  placeholder?: string;
  rows?: number;
  type?: string;
  onClick?: (event: MouseEvent) => void;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Attrs | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) {
    if (attrs.class) node.className = attrs.class;
    if (attrs.title) node.title = attrs.title;
    if (attrs.placeholder && "placeholder" in node)
      (node as HTMLTextAreaElement).placeholder = attrs.placeholder;
    if (attrs.rows && node instanceof HTMLTextAreaElement) node.rows = attrs.rows;
    if (attrs.type && node instanceof HTMLButtonElement)
      node.type = attrs.type as "button" | "submit" | "reset";
    if (attrs.onClick) node.addEventListener("click", attrs.onClick as EventListener);
  }
  append(node, children);
  return node;
}

function append(node: HTMLElement, children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined) continue;
    if (Array.isArray(child)) append(node, child);
    else node.append(child);
  }
}

const fill = (node: HTMLElement, ...children: Child[]): void => {
  node.textContent = "";
  append(node, children);
};

const clock = (iso: string): string => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
};

const tokens = (count: number): string =>
  count >= 10_000
    ? `${Math.round(count / 1000)}k`
    : count >= 1000
      ? `${(count / 1000).toFixed(1)}k`
      : String(count);

/**
 * Model prose, pretty-printed. The renderer builds DOM nodes and never assigns innerHTML, so
 * this is still the text-only trust rule — markdown just picks the elements around the text.
 */
function prose(cls: string, text: string): HTMLElement {
  const node = el("div", { class: `${cls} md` });
  node.append(renderMarkdown(text));
  return node;
}

/** A row from an action card: prose rows render as markdown, literal rows stay byte-exact. */
const rowText = (row: ActionRowView): HTMLElement =>
  row.markdown ? prose("rowtext", row.text) : el("div", { class: "rowtext" }, row.text);

/* ── state ───────────────────────────────────────────────────────────────────────────────── */

let state: ChatState | null = null;
let mode: "compose" | "reply" | null = null;
let openCount = -1;
let menuOpen = false;
let notice: { text: string; tone: "ok" | "warn" | "danger" } | null = null;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;

const saved = vscode.getState();

/* ── skeleton: built once so the boxes never lose the caret to a repaint ─────────────────── */

const app = document.getElementById("app")!;
const headHost = el("div", { class: "head" });
const flagsHost = el("div");
const transcriptHost = el("div", { class: "transcript" });
const feedbackHost = el("div");
const askbarHost = el("div");
const composerHost = el("div", { class: "composer" });
document.body.replaceChildren();
document.body.append(headHost, flagsHost, transcriptHost, feedbackHost, askbarHost, composerHost);
app.remove();

const messageBox = el("textarea", {
  class: "mono",
  rows: 1,
  placeholder: "Describe what you want done…",
});
messageBox.value = saved?.draft ?? "";
const replyBox = el("textarea", {
  class: "mono",
  rows: 4,
  placeholder: "Paste the model's reply — Ctrl/⌘+Enter accepts it",
});
replyBox.value = saved?.paste ?? "";
replyBox.spellcheck = false;

const persist = (): void => vscode.setState({ draft: messageBox.value, paste: replyBox.value });

function autosize(box: HTMLTextAreaElement, max: number): void {
  box.style.setProperty("height", "auto");
  box.style.setProperty("height", `${Math.min(box.scrollHeight, max)}px`);
}

messageBox.addEventListener("input", () => {
  persist();
  autosize(messageBox, 200);
});
messageBox.addEventListener("keydown", (event) => {
  // Enter sends and Shift+Enter breaks the line, as every chat composer does.
  if (event.key !== "Enter" || event.shiftKey) return;
  event.preventDefault();
  send();
});
replyBox.addEventListener("input", () => {
  persist();
  autosize(replyBox, 200);
});
replyBox.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) accept();
});
// Plain text at the exact bytes the operator pasted, so no rich-text coercion can reach the
// buffer that is posted: the raw artifact must be what they actually pasted.
replyBox.addEventListener("paste", (event) => {
  const raw = event.clipboardData?.getData("text/plain");
  if (raw === undefined) return;
  event.preventDefault();
  replyBox.setRangeText(raw, replyBox.selectionStart, replyBox.selectionEnd, "end");
  persist();
  autosize(replyBox, 200);
});

function send(): void {
  if (!state?.session) return;
  const typed = messageBox.value.trim();
  if (!typed && !state.task.trim()) return;
  post({ type: "send", text: typed });
  messageBox.value = "";
  persist();
  autosize(messageBox, 200);
  mode = null;
}

function accept(): void {
  if (!replyBox.value) return;
  post({ type: "accept", raw: replyBox.value });
}

function currentMode(): "compose" | "reply" {
  if (mode) return mode;
  return (state?.openTurns.length ?? 0) > 0 ? "reply" : "compose";
}

/* ── header ──────────────────────────────────────────────────────────────────────────────── */

function renderHead(): void {
  const session = state?.session;
  fill(
    headHost,
    el("span", { class: "mark" }, "◇"),
    el(
      "button",
      {
        class: "headbtn trunc",
        type: "button",
        title: "Switch or start a session",
        onClick: () => post({ type: "pickSession" }),
      },
      el("div", { class: "title" }, "Webilot"),
      el(
        "div",
        { class: "sub muted trunc" },
        session
          ? `${session.label} · chat #${session.epoch} since ${session.epochStart}`
          : (state?.reason ?? "Connecting…"),
      ),
    ),
    el("span", { class: "spacer" }),
    state?.repo
      ? el(
          "button",
          {
            class: "pill pillbtn trunc",
            type: "button",
            title: `Anchored to ${state.repo.root}${state.repo.dirty ? " (uncommitted changes)" : ""} — click to switch repository`,
            onClick: () => post({ type: "pickRepository" }),
          },
          `${state.repo.name} · ${state.repo.branch}${state.repo.dirty ? " ·*" : ""}`,
        )
      : null,
    el(
      "button",
      {
        class: "iconbtn",
        type: "button",
        title: "Start a new chat session",
        onClick: () => post({ type: "newChat" }),
      },
      "＋",
    ),
  );
  fill(
    flagsHost,
    state?.flags.length
      ? el(
          "div",
          { class: "flags" },
          state.flags.map((flag) => el("span", { class: "pill pill-info" }, flag)),
        )
      : null,
  );
}

/* ── transcript ──────────────────────────────────────────────────────────────────────────── */

const STATUS_PILL: Record<string, string> = {
  complete: "pill-ok",
  needs_context: "pill-warn",
  partial: "pill-info",
};

function operatorBubble(turn: OperatorTurnView): HTMLElement {
  return el(
    "div",
    { class: "turn turn-operator" },
    el(
      "div",
      { class: "bubble" },
      el(
        "div",
        { class: "bubblehead" },
        el("span", { class: "who" }, "you"),
        el("span", { class: "turnid" }, turn.turnId),
        el("span", { class: "pill" }, turn.templateId),
        turn.open ? el("span", { class: "pill pill-info" }, "waiting for a reply") : null,
        turn.expired ? el("span", { class: "pill pill-warn" }, "expired") : null,
        turn.discarded ? el("span", { class: "pill pill-warn" }, "discarded") : null,
        turn.rejected
          ? el("span", { class: "pill pill-danger" }, `${turn.rejected} rejected`)
          : null,
        turn.builtAt ? el("span", { class: "time" }, clock(turn.builtAt)) : null,
      ),
      el("div", { class: "tasktext" }, turn.task),
      turn.criteria.length
        ? el(
            "ul",
            { class: "criteria" },
            turn.criteria.map((line) => el("li", null, line)),
          )
        : null,
      el(
        "div",
        { class: "chips", title: "What this message carried" },
        turn.items.map((item) =>
          el(
            "span",
            { class: `chip chip-${item.kind === "source" ? "source" : "skill"}` },
            el("span", { class: "trunc" }, item.label),
            el("span", { class: "n" }, tokens(item.tokens)),
          ),
        ),
      ),
      el(
        "div",
        { class: "composer-actions" },
        el(
          "span",
          { class: "hint", title: "Only source context authorizes patch paths" },
          `${turn.allowedPaths.length} authorized path(s) · ${turn.digest}`,
        ),
        el("span", { class: "spacer" }),
        turn.open
          ? el(
              "button",
              {
                class: "btn-ghost btn",
                type: "button",
                title: "Copy this message again. Nothing new is created.",
                onClick: () => post({ type: "copyTurn", turnId: turn.turnId }),
              },
              "⧉ copy",
            )
          : null,
        turn.open
          ? el(
              "button",
              {
                class: "btn-ghost btn",
                type: "button",
                title: "Discard this open turn; a reply to it will be rejected",
                onClick: () => post({ type: "discardTurn", turnId: turn.turnId }),
              },
              "discard",
            )
          : null,
      ),
    ),
  );
}

function actionCard(card: ActionCardView, turnId: string): HTMLElement {
  return el(
    "div",
    { class: card.danger ? "card card-danger" : "card" },
    el(
      "div",
      { class: "cardhead" },
      el("span", { class: "cardtitle" }, card.title),
      card.badges.map((badge) => el("span", { class: "pill" }, badge)),
    ),
    card.rows.length || card.asks.length || card.offerApply || card.diff.length
      ? el(
          "div",
          { class: "cardbody" },
          card.rows.map((row) =>
            el(
              "div",
              { class: row.untrusted ? "row row-untrusted" : "row" },
              el("div", { class: "rowlabel" }, row.label),
              rowText(row),
            ),
          ),
          card.grantAll
            ? el(
                "div",
                { class: "buttons" },
                el(
                  "button",
                  {
                    class: "btn btn-primary",
                    type: "button",
                    title:
                      "Grant every pending file ask exactly as locally resolved. Attached context authorizes patches to it.",
                    onClick: () => post({ type: "grantAllAsks" }),
                  },
                  `Accept all ${card.grantAll} files`,
                ),
              )
            : null,
          card.asks.map((ask) =>
            el(
              "div",
              { class: `ask is-${ask.status}` },
              el(
                "div",
                { class: "askhead" },
                el("span", { class: "pill" }, ask.kind),
                el("span", { class: "pill" }, ask.status),
                ask.refusal ? el("span", { class: "pill pill-warn" }, ask.refusal) : null,
              ),
              el("div", { class: "askdisplay" }, ask.display),
              el(
                "div",
                { class: "row row-untrusted" },
                el("div", { class: "rowlabel" }, "reason · from web chat"),
                prose("rowtext", ask.reason),
              ),
              ask.canGrant || ask.canSearch || ask.canDeny
                ? el(
                    "div",
                    { class: "buttons" },
                    ask.canGrant
                      ? el(
                          "button",
                          {
                            class: "btn btn-primary",
                            type: "button",
                            title:
                              "Attach this file to context. Attached context authorizes patches to it.",
                            onClick: () => post({ type: "grantAsk", id: ask.id }),
                          },
                          "Grant",
                        )
                      : null,
                    ask.canSearch
                      ? el(
                          "button",
                          {
                            class: "btn btn-primary",
                            type: "button",
                            title:
                              "Runs a fixed-string git grep locally. It returns coordinates, never content, and grants nothing by itself.",
                            onClick: () => post({ type: "searchAsk", id: ask.id }),
                          },
                          ask.hits ? "Search again" : "Search repository",
                        )
                      : null,
                    ask.canDeny
                      ? el(
                          "button",
                          {
                            class: "btn",
                            type: "button",
                            onClick: () => post({ type: "denyAsk", id: ask.id }),
                          },
                          "Deny…",
                        )
                      : null,
                  )
                : null,
              ask.hits
                ? ask.hits.length
                  ? el(
                      "div",
                      { class: "hits" },
                      ask.hits.map((hit) =>
                        el(
                          "button",
                          {
                            class: "hit",
                            type: "button",
                            title: `Attach ${hit.path}:${hit.line} as the granted coordinate`,
                            onClick: () =>
                              post({
                                type: "grantAskHit",
                                id: ask.id,
                                path: hit.path,
                                line: hit.line,
                              }),
                          },
                          el("span", { class: "hit-at" }, `${hit.path}:${hit.line}`),
                          el("span", { class: "hit-excerpt" }, hit.excerpt),
                        ),
                      ),
                    )
                  : el("div", { class: "hint" }, "No hits — deny with not_found to say so.")
                : null,
            ),
          ),
          card.offerApply
            ? el(
                "div",
                { class: "buttons" },
                el(
                  "button",
                  {
                    class: "btn btn-primary",
                    type: "button",
                    title: "Opens the full diff, then asks before touching the worktree",
                    onClick: () => post({ type: "applyPatch" }),
                  },
                  "Review & apply",
                ),
                el(
                  "button",
                  {
                    class: "btn",
                    type: "button",
                    onClick: () => post({ type: "openDiff", turnId }),
                  },
                  "Open diff",
                ),
              )
            : null,
        )
      : null,
    card.diff.length
      ? el(
          "div",
          { class: "diff" },
          card.diff.map((line) => el("div", { class: `d-${line.kind}` }, line.text)),
        )
      : null,
  );
}

function modelBubble(turn: ModelTurnView): HTMLElement {
  return el(
    "div",
    { class: "turn turn-model" },
    el(
      "div",
      { class: "bubble" },
      el(
        "div",
        { class: "bubblehead" },
        el("span", { class: "who" }, "model"),
        el("span", { class: "turnid" }, turn.turnId),
        el("span", { class: `pill ${STATUS_PILL[turn.status] ?? ""}` }, turn.status),
        el("span", { class: "badge badge-untrusted" }, "from web chat"),
        turn.applied ? el("span", { class: "pill pill-ok" }, "patch applied") : null,
        turn.stale ? el("span", { class: "pill pill-warn" }, "stale resolution") : null,
        turn.answeredAt ? el("span", { class: "time" }, clock(turn.answeredAt)) : null,
      ),
      el(
        "div",
        { class: "row row-untrusted" },
        el("div", { class: "rowlabel" }, "summary · from web chat"),
        prose("rowtext", turn.summary),
      ),
      turn.message
        ? el(
            "div",
            { class: "row row-untrusted" },
            el("div", { class: "rowlabel" }, "message · from web chat"),
            prose("rowtext", turn.message),
          )
        : null,
      turn.actions.map((card) => actionCard(card, turn.turnId)),
      turn.continuation
        ? el(
            "div",
            { class: "card" },
            el(
              "div",
              { class: "cardhead" },
              el("span", { class: "cardtitle" }, "continuation"),
              el("span", { class: "pill pill-info" }, "rides into the next message"),
            ),
            el(
              "div",
              { class: "cardbody" },
              el(
                "div",
                { class: "row row-untrusted" },
                el("div", { class: "rowlabel" }, "continuation · from web chat"),
                prose("rowtext", turn.continuation),
              ),
            ),
          )
        : null,
    ),
  );
}

function turnView(turn: TurnView): Child {
  return [
    turn.operator ? operatorBubble(turn.operator) : null,
    turn.error ? el("div", { class: "banner banner-warn" }, turn.error) : null,
    turn.model ? modelBubble(turn.model) : null,
  ];
}

let transcriptKey = "";

function renderTranscript(): void {
  if (!state) return;
  const key = JSON.stringify([state.version, state.transcript.length]);
  if (key === transcriptKey) return;
  transcriptKey = key;
  const pinned =
    transcriptHost.scrollTop + transcriptHost.clientHeight >= transcriptHost.scrollHeight - 40;
  if (!state.session) {
    fill(
      transcriptHost,
      el(
        "div",
        { class: "empty" },
        el("div", { class: "t" }, "No session is open"),
        el("div", null, state.reason ?? "Open a Git repository to begin."),
      ),
    );
    return;
  }
  if (!state.transcript.length) {
    fill(
      transcriptHost,
      el(
        "div",
        { class: "empty" },
        el("div", { class: "t" }, "Nothing has been sent yet"),
        el(
          "div",
          null,
          "Attach files with ＋ or a right-click in the explorer, write what you want done, and send.",
        ),
      ),
    );
    return;
  }
  fill(transcriptHost, state.transcript.map(turnView));
  if (pinned) transcriptHost.scrollTop = transcriptHost.scrollHeight;
}

/* ── rejection + notice feedback ─────────────────────────────────────────────────────────── */

const STAGES = ["frame", "json", "binding", "budget", "schema", "policy", "git"] as const;

function renderFeedback(): void {
  const rejection = state?.rejection;
  fill(
    feedbackHost,
    notice
      ? el(
          "div",
          { class: `banner banner-${notice.tone}` },
          el("span", { class: "banner-body" }, notice.text),
        )
      : null,
    rejection
      ? el(
          "div",
          { class: "banner banner-danger" },
          el("span", { class: "banner-title" }, `refused at ${rejection.stage}`),
          el("span", { class: "banner-body" }, rejection.message),
          el(
            "div",
            { class: "stages" },
            STAGES.map((name) =>
              el("span", { class: `pill ${name === rejection.stage ? "pill-danger" : ""}` }, name),
            ),
          ),
          rejection.errors.map((error) =>
            el(
              "div",
              { class: "row" },
              el("div", { class: "rowlabel" }, error.code),
              el("div", { class: "rowtext" }, error.message),
              error.suggestions.length
                ? el("div", { class: "hint" }, error.suggestions.join("\n"))
                : null,
            ),
          ),
          el(
            "div",
            { class: "buttons" },
            rejection.offerCopy
              ? el(
                  "button",
                  {
                    class: "btn btn-primary",
                    type: "button",
                    title:
                      "Copies the harness's own refusal notice. Paste it into the same chat; the turn stays open and a corrected reply binds to it.",
                    onClick: () => post({ type: "copyRejection" }),
                  },
                  "Copy rejection for the chat",
                )
              : null,
            el(
              "button",
              {
                class: "btn btn-ghost",
                type: "button",
                onClick: () => post({ type: "dismissRejection" }),
              },
              "Dismiss",
            ),
          ),
          el(
            "span",
            { class: "hint" },
            "Your text is untouched and the message is still open. The raw bytes were kept either way.",
          ),
        )
      : null,
  );
  if (notice || rejection) feedbackHost.className = "composer";
  else feedbackHost.className = "";
}

function showNotice(text: string, tone: "ok" | "warn" | "danger"): void {
  notice = { text, tone };
  renderFeedback();
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    notice = null;
    renderFeedback();
  }, 6000);
}

/* ── pending-ask popover: grant context right where the next message is written ──────────── */

function renderAskbar(): void {
  const asks = state?.session ? state.pendingAsks : [];
  if (!asks.length) {
    fill(askbarHost);
    askbarHost.className = "";
    return;
  }
  const grantable = asks.filter((ask) => ask.canGrant).length;
  fill(
    askbarHost,
    el(
      "div",
      { class: "askbar" },
      el(
        "div",
        { class: "askbar-head" },
        el("span", { class: "askbar-title" }, `The model asked for ${asks.length} thing${asks.length > 1 ? "s" : ""}`),
        el("span", { class: "spacer" }),
        grantable >= 2
          ? el(
              "button",
              {
                class: "btn btn-primary",
                type: "button",
                title:
                  "Grant every pending file ask exactly as locally resolved. Attached context authorizes patches to it.",
                onClick: () => post({ type: "grantAllAsks" }),
              },
              `Grant all ${grantable} files`,
            )
          : null,
      ),
      el(
        "div",
        { class: "askbar-list" },
        asks.map((ask) => [
          el(
            "div",
            { class: "askbar-item", title: `Asked because (from web chat): ${ask.reason}` },
            el("span", { class: "pill" }, ask.kind),
            el("span", { class: "askbar-display trunc" }, ask.display),
            ask.canGrant
              ? el(
                  "button",
                  {
                    class: "btn btn-primary btn-sm",
                    type: "button",
                    title: "Attach this file to context. Attached context authorizes patches to it.",
                    onClick: () => post({ type: "grantAsk", id: ask.id }),
                  },
                  "Grant",
                )
              : null,
            ask.canSearch
              ? el(
                  "button",
                  {
                    class: "btn btn-primary btn-sm",
                    type: "button",
                    title:
                      "Runs a fixed-string git grep locally. Hits travel with the next message as coordinates.",
                    onClick: () => post({ type: "searchAsk", id: ask.id }),
                  },
                  "Search",
                )
              : null,
            el(
              "button",
              {
                class: "btn btn-sm",
                type: "button",
                title: "Refuse with a typed reason the model will see",
                onClick: () => post({ type: "denyAsk", id: ask.id }),
              },
              "Deny…",
            ),
          ),
          ask.hits?.length
            ? el(
                "div",
                { class: "askbar-hits" },
                ask.hits.map((hit) =>
                  el(
                    "button",
                    {
                      class: "hit",
                      type: "button",
                      title: `Attach ${hit.path}:${hit.line} as the granted coordinate`,
                      onClick: () =>
                        post({ type: "grantAskHit", id: ask.id, path: hit.path, line: hit.line }),
                    },
                    el("span", { class: "hit-at" }, `${hit.path}:${hit.line}`),
                    el("span", { class: "hit-excerpt" }, hit.excerpt),
                  ),
                ),
              )
            : null,
        ]),
      ),
      el(
        "span",
        { class: "hint" },
        "Granted context travels with the next message you send. Details live on the ask cards above.",
      ),
    ),
  );
  askbarHost.className = "composer askbar-wrap";
}

/* ── attach menu ─────────────────────────────────────────────────────────────────────────── */

const menuHost = el("div", { class: "menuwrap" });

function closeMenu(): void {
  if (!menuOpen) return;
  menuOpen = false;
  fill(menuHost);
  document.removeEventListener("click", onDocumentClick, true);
  document.removeEventListener("keydown", onMenuKey, true);
}

function onDocumentClick(event: MouseEvent): void {
  const target = event.target;
  if (target instanceof Node && menuHost.contains(target)) return;
  closeMenu();
}

function onMenuKey(event: KeyboardEvent): void {
  if (event.key === "Escape") closeMenu();
}

function menuItem(label: string, detail: string, run: () => void): HTMLElement {
  return el(
    "button",
    {
      class: "menu-item",
      type: "button",
      onClick: () => {
        closeMenu();
        run();
      },
    },
    el("span", null, label),
    el("span", { class: "d" }, detail),
  );
}

/* ── modals ──────────────────────────────────────────────────────────────────────────────── */

function openModal(build: (close: () => void) => HTMLElement): void {
  const overlay = el("div", { class: "overlay" });
  const close = (): void => overlay.remove();
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) close();
  });
  overlay.append(build(close));
  document.body.append(overlay);
}

function textModal(
  title: string,
  hint: string,
  value: string,
  placeholder: string,
  save: (next: string) => void,
): void {
  openModal((close) => {
    const box = el("textarea", { class: "mono", rows: 6, placeholder });
    box.value = value;
    box.spellcheck = false;
    return el(
      "div",
      { class: "modal" },
      el("h2", null, title),
      el("span", { class: "hint" }, hint),
      box,
      el(
        "div",
        { class: "right" },
        el("button", { class: "btn btn-ghost", type: "button", onClick: close }, "Cancel"),
        el(
          "button",
          {
            class: "btn btn-primary",
            type: "button",
            onClick: () => {
              close();
              save(box.value);
            },
          },
          "Save",
        ),
      ),
    );
  });
}

function openMenu(): void {
  if (!state?.session) return;
  menuOpen = true;
  const skills = state.chips.filter((chip) => chip.kind === "skill").length;
  fill(
    menuHost,
    el(
      "div",
      { class: "menu" },
      menuItem("Files and lines", "Attach source the model may read and patch", () =>
        post({ type: "attachFiles" }),
      ),
      menuItem("Skills", `${skills} attached · repository instructions`, () =>
        post({ type: "editSkills" }),
      ),
      menuItem("Import a skill…", "Copy a SKILL.md from anywhere into this repository", () =>
        post({ type: "importSkill" }),
      ),
      menuItem("Acceptance criteria", `${state.criteria.length} listed`, () =>
        textModal(
          "Acceptance criteria",
          "One per line. They travel as a list, not as prose.",
          state?.criteria.join("\n") ?? "",
          "The patch applies cleanly\nNo new dependency",
          (next) =>
            post({
              type: "setCriteria",
              lines: next
                .split("\n")
                .map((line) => line.trim())
                .filter(Boolean),
            }),
        ),
      ),
      menuItem("System prompt", state.systemPrompt ? "set" : "empty", () =>
        textModal(
          "System prompt",
          "A short standing instruction bound into every message. Empty disables it.",
          state?.systemPrompt ?? "",
          "Keep hunk counts exact.",
          (next) => post({ type: "setSystemPrompt", text: next.trim() }),
        ),
      ),
      menuItem(
        "Answer style",
        state.templates.find((entry) => entry.selected)?.id ?? "template",
        () => post({ type: "editTemplate" }),
      ),
      el("div", { class: "menu-sep" }),
      state.handoffArmed
        ? menuItem("Disarm handoff", "Keep this conversation instead", () =>
            post({ type: "armHandoff", on: false }),
          )
        : menuItem("Hand off to a new chat", "Carry this work into a fresh conversation", () =>
            post({ type: "armHandoff", on: true }),
          ),
    ),
  );
  document.addEventListener("click", onDocumentClick, true);
  document.addEventListener("keydown", onMenuKey, true);
}

/* ── composer ────────────────────────────────────────────────────────────────────────────── */

function renderComposer(): void {
  if (!state?.session) {
    fill(composerHost, el("div", { class: "idle" }, state?.reason ?? "Connecting…"));
    return;
  }
  const open = state.openTurns;
  const sourceChips = state.chips.filter((chip) => chip.kind === "source").length;
  const chips = el(
    "div",
    { class: "composer-chips" },
    state.chips.map((chip) =>
      el(
        "span",
        { class: `chip chip-${chip.kind}` },
        el("span", { class: "trunc" }, chip.label),
        el(
          "button",
          {
            class: "x",
            type: "button",
            title: `Remove ${chip.label}`,
            onClick: () => post({ type: "removeChip", value: chip.value, kind: chip.kind }),
          },
          "×",
        ),
      ),
    ),
    sourceChips >= 2
      ? el(
          "button",
          {
            class: "chip chip-clear",
            type: "button",
            title: "Remove every attached source selection. Skills stay.",
            onClick: () => post({ type: "clearContext" }),
          },
          "× clear sources",
        )
      : null,
    state.preview
      ? el(
          "span",
          {
            class: state.preview.omitted ? "pill pill-warn" : "pill",
            title: state.preview.omitted
              ? `${state.preview.omitted} attached item(s) do not fit and would be left out whole`
              : "Estimated size of the next message, from a local heuristic",
          },
          state.preview.omitted
            ? `≈${tokens(state.preview.tokens)} tok · ${state.preview.omitted} won't fit`
            : `≈${tokens(state.preview.tokens)} tok`,
        )
      : null,
  );
  if (currentMode() === "reply") {
    fill(
      composerHost,
      el(
        "div",
        { class: "composer-actions" },
        el("span", { class: "hint" }, "Paste the reply from your chat"),
        el("span", { class: "spacer" }),
        open.map((turn) =>
          el(
            "button",
            {
              class: "btn btn-ghost",
              type: "button",
              title: "Copy that message again. Nothing new is created.",
              onClick: () => post({ type: "copyTurn", turnId: turn.turnId }),
            },
            open.length === 1 ? "⧉ copy the message again" : `⧉ ${turn.turnId}`,
          ),
        ),
      ),
      replyBox,
      el(
        "div",
        { class: "composer-actions" },
        el(
          "button",
          {
            class: "btn btn-ghost",
            type: "button",
            onClick: () => {
              mode = "compose";
              render();
              messageBox.focus();
            },
          },
          "Write another message instead",
        ),
        el("span", { class: "spacer" }),
        el(
          "button",
          { class: "btn", type: "button", onClick: () => post({ type: "readClipboard" }) },
          "⇤ Read clipboard",
        ),
        el("button", { class: "btn btn-primary", type: "button", onClick: accept }, "Accept reply"),
      ),
      el(
        "span",
        { class: "hint" },
        "Every reply is checked against the message it answers before anything is applied.",
      ),
    );
    return;
  }
  fill(
    composerHost,
    chips,
    el(
      "div",
      { class: "composer-box" },
      el(
        "div",
        { class: "menuwrap" },
        el(
          "button",
          {
            class: "plus",
            type: "button",
            title: "Attach files, skills, and instructions",
            onClick: () => (menuOpen ? closeMenu() : openMenu()),
          },
          "＋",
        ),
        menuHost,
      ),
      messageBox,
      el(
        "button",
        {
          class: "sendbtn",
          type: "button",
          title: "Copy this message for your web chat",
          onClick: send,
        },
        "↑",
      ),
    ),
    open.length
      ? el(
          "div",
          { class: "composer-actions" },
          el(
            "button",
            {
              class: "btn btn-ghost",
              type: "button",
              onClick: () => {
                mode = "reply";
                render();
                replyBox.focus();
              },
            },
            open.length === 1
              ? "A message is still waiting for a reply — paste it"
              : `${open.length} messages are still waiting for replies — paste one`,
          ),
        )
      : el(
          "span",
          { class: "hint" },
          "Sending copies the message to your clipboard. Nothing is transmitted from here.",
        ),
  );
}

/* ── top-level render ────────────────────────────────────────────────────────────────────── */

function render(): void {
  renderHead();
  renderTranscript();
  renderFeedback();
  renderAskbar();
  renderComposer();
}

window.addEventListener("message", (event: MessageEvent<HostMessage>) => {
  const message = event.data;
  if (message.type === "clipboard") {
    replyBox.value = message.text;
    persist();
    autosize(replyBox, 200);
    replyBox.focus();
    return;
  }
  if (message.type === "notice") {
    showNotice(message.text, message.tone);
    return;
  }
  if (message.type === "accepted") {
    // The refusal case keeps the text: the turn stays open and a correction binds to it.
    replyBox.value = "";
    persist();
    autosize(replyBox, 200);
    mode = null;
    return;
  }
  if (message.type !== "state") return;
  if (state && message.version <= state.version) return;
  state = message;
  const open = state.openTurns.length;
  if (open !== openCount) {
    // A new message going out, or a reply landing, retires whichever side the operator forced.
    openCount = open;
    mode = null;
  }
  transcriptKey = "";
  render();
});

render();
post({ type: "ready" });
