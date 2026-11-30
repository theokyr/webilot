/**
 * The chat. One transcript, one composer, and nothing that decides anything: every gesture is a
 * command to the host, and everything shown arrives in a ChatState. The same bundle runs in the
 * browser console and in the VS Code webview; only the platform underneath differs.
 *
 * Model-authored strings arrive flagged `untrusted` and are rendered through textContent, as
 * text, always — this file never assigns innerHTML.
 */
import type {
  ActionCardView,
  ActionRowView,
  ChatState,
  ClientCommand,
  ModelTurnView,
  Notice,
  OperatorTurnView,
  TurnView,
} from "@webilot/app/contract";
import { el, fill, type Child } from "./dom.js";
import { renderMarkdown } from "./markdown.js";
import {
  chooseMany,
  chooseOne,
  chooseRefusal,
  confirmModal,
  openModal,
  pickFiles,
} from "./pickers.js";
import { browserPlatform, vscodePlatform, type NativeAction } from "./platform.js";

const inVscode = "acquireVsCodeApi" in window;
const browser = inVscode ? undefined : browserPlatform();
const platform = browser ?? vscodePlatform();
if (browser) document.body.classList.add("browser");

/**
 * Sends one command and follows its answer: a confirmation is asked for and the command resent
 * only on the operator's yes, copied bytes go to the clipboard, and an error is shown. Notices
 * arrive on the state stream, so every attached client sees them.
 */
async function run(command: ClientCommand): Promise<boolean> {
  let result;
  try {
    result = await platform.command(command);
  } catch (cause) {
    showNotice((cause as Error).message, "danger");
    return false;
  }
  if (result.copy !== undefined)
    await platform
      .writeClipboard(result.copy)
      .catch(() =>
        showNotice(
          "The clipboard refused the write. Copy the message again from its card.",
          "danger",
        ),
      );
  if (!result.ok) {
    if (!result.notice) showNotice(result.error, "danger");
    return false;
  }
  if (result.accepted) {
    // The refusal case keeps the text: the turn stays open and a correction binds to it.
    replyBox.value = "";
    persist();
    autosize(replyBox, 200);
    mode = null;
  }
  if (result.confirm) {
    if (!(await confirmModal(result.confirm))) return false;
    // The token names what the dialog showed; the host refuses if that has changed since.
    const token = result.confirm.token;
    return run({ ...command, confirmed: true, ...(token ? { token } : {}) } as ClientCommand);
  }
  return true;
}
const post = (command: ClientCommand): void => void run(command);

/** A gesture the platform may handle natively; otherwise the in-page picker runs. */
async function gesture(action: NativeAction, argument?: string): Promise<void> {
  if (platform.native(action, argument)) return;
  if (!state?.session) return;
  try {
    switch (action) {
      case "attachFiles": {
        const attached = state.chips
          .filter((chip) => chip.kind === "source")
          .map((chip) => chip.value);
        const paths = await pickFiles(platform, attached);
        if (paths?.length) post({ type: "attach", paths });
        return;
      }
      case "editSkills": {
        const skills = await platform.query({ type: "skills" });
        const names = await chooseMany(
          "Skills packed into every message",
          skills.available,
          skills.selected,
        );
        if (names) post({ type: "setSkills", names });
        return;
      }
      case "editTemplate": {
        const id = await chooseOne(
          "Answer style — packed verbatim into every message",
          state.templates.map((entry) => ({
            value: entry.id,
            label: entry.id,
            detail: entry.text,
            current: entry.selected,
          })),
        );
        if (id) post({ type: "setTemplate", id });
        return;
      }
      case "pickSession": {
        const sessions = await platform.query({ type: "sessions" });
        const id = await chooseOne("Sessions for this repository", [
          { value: "", label: "＋ New session", detail: "The current session stays on disk" },
          ...sessions.map((session) => ({
            value: session.id,
            label: session.label,
            detail: session.description,
            current: session.current,
          })),
        ]);
        if (id === "") post({ type: "newChat" });
        else if (id) post({ type: "switchSession", id });
        return;
      }
      case "pickRepository": {
        if (!browser) return;
        const repos = await browser.repos();
        const id = await chooseOne("Repositories open on this host", [
          ...repos.map((repo) => ({
            value: repo.id,
            label: repo.name,
            detail: repo.root,
            current: repo.id === browser.repo(),
          })),
          {
            value: "+",
            label: "＋ Open another repository…",
            detail: "Any path inside a Git repository",
          },
        ]);
        if (id === "+") {
          const path = window.prompt("Path inside a Git repository");
          if (path) browser.switchRepo((await browser.openRepo(path)).id);
        } else if (id) browser.switchRepo(id);
        return;
      }
      case "importSkill":
      case "openDiff":
        return;
    }
  } catch (cause) {
    showNotice((cause as Error).message, "danger");
  }
}

async function readClipboard(): Promise<void> {
  try {
    replyBox.value = await platform.readClipboard();
  } catch {
    showNotice("The clipboard could not be read here. Paste into the box instead.", "warn");
    return;
  }
  persist();
  autosize(replyBox, 200);
  replyBox.focus();
}

async function deny(id: string): Promise<void> {
  const reason = await chooseRefusal();
  if (reason) post({ type: "denyAsk", id, reason });
}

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
let notice: Notice | null = null;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;

const saved = platform.load();

/* ── skeleton: built once so the boxes never lose the caret to a repaint ─────────────────── */

const headHost = el("div", { class: "head" });
const flagsHost = el("div");
const transcriptHost = el("div", { class: "transcript" });
const feedbackHost = el("div");
const askbarHost = el("div");
const composerHost = el("div", { class: "composer" });
document.body.replaceChildren();
document.body.append(headHost, flagsHost, transcriptHost, feedbackHost, askbarHost, composerHost);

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

const persist = (): void => platform.save({ draft: messageBox.value, paste: replyBox.value });

function autosize(box: HTMLTextAreaElement, max: number): void {
  box.style.setProperty("height", "auto");
  box.style.setProperty("height", `${Math.min(box.scrollHeight, max)}px`);
}

messageBox.addEventListener("input", () => {
  persist();
  autosize(messageBox, 200);
});
messageBox.addEventListener("keydown", (event) => {
  // Enter sends and Shift+Enter breaks the line, as every chat composer does. An IME still
  // composing owns its Enter.
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  void send();
});
replyBox.addEventListener("input", () => {
  persist();
  autosize(replyBox, 200);
});
replyBox.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) void accept();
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

// One send and one accept at a time: a second Enter or click while the first is still in
// flight would open a second dialog, or paste the same reply twice.
let sending = false;
let accepting = false;

async function send(): Promise<void> {
  if (!state?.session || sending) return;
  const typed = messageBox.value.trim();
  if (!typed && !state.task.trim()) return;
  sending = true;
  let sent = false;
  try {
    sent = await run({ type: "send", text: typed });
  } finally {
    sending = false;
  }
  // A cancelled or refused send keeps what was typed.
  if (!sent) return;
  if (messageBox.value.trim() === typed) {
    messageBox.value = "";
    persist();
    autosize(messageBox, 200);
  }
  mode = null;
}

async function accept(): Promise<void> {
  if (!replyBox.value || accepting) return;
  accepting = true;
  try {
    await run({ type: "accept", raw: replyBox.value });
  } finally {
    accepting = false;
  }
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
        onClick: () => void gesture("pickSession"),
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
            onClick: () => void gesture("pickRepository"),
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
      turn.taskChanged
        ? el("div", { class: "tasktext" }, turn.task)
        : el("div", { class: "hint", title: turn.task }, "Task unchanged — carried for reference"),
      turn.message ? el("div", { class: "tasktext" }, turn.message) : null,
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
          {
            class: "hint",
            title: `Editable paths: files this chat has been sent as source\n${turn.allowedPaths.join("\n")}`,
          },
          `${turn.allowedPaths.length} editable path(s) · ${turn.digest}`,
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
          card.asks.map((ask) =>
            el(
              "div",
              {
                class: `ask is-${ask.status}`,
                title: `Asked because (from web chat): ${ask.reason}`,
              },
              el("span", { class: "pill" }, ask.kind),
              el("span", { class: "askdisplay trunc" }, ask.display),
              el(
                "span",
                { class: ask.refusal ? "pill pill-warn" : "pill" },
                ask.refusal ??
                  (ask.hits
                    ? `${ask.hits.length} hit${ask.hits.length === 1 ? "" : "s"}`
                    : ask.status),
              ),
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
                    title: "Asks before touching the worktree; the diff below is what applies",
                    onClick: () => post({ type: "applyPatch" }),
                  },
                  "Review & apply",
                ),
                platform.lacks.has("openDiff")
                  ? null
                  : el(
                      "button",
                      {
                        class: "btn",
                        type: "button",
                        onClick: () => void gesture("openDiff", turnId),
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
  // The host changes transcriptRev exactly when the transcript changes; nothing else repaints it.
  const key = `${state.session?.id ?? ""}:${state.transcriptRev}`;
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
            [
              rejection.turnOpen
                ? `Message ${rejection.turnId} is still open; a corrected reply binds to it.`
                : "No message was left open by this refusal.",
              rejection.carried ? "Your next message already told the model about it." : "",
              "The raw bytes were kept either way.",
            ]
              .filter(Boolean)
              .join(" "),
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

let askbarOpen = true;
const openHits = new Set<string>();
const HITS_SHOWN = 8;

/**
 * Everything the model asked for, one line each, with one button that answers all of it. File
 * asks are granted; searches already ran when the reply arrived and show their hit counts, with
 * the hits themselves one click away rather than spread across the panel.
 */
function renderAskbar(): void {
  const asks = state?.session ? state.pendingAsks : [];
  if (!asks.length) {
    fill(askbarHost);
    askbarHost.className = "";
    return;
  }
  const actionable = asks.filter((ask) => ask.canGrant || (ask.canSearch && !ask.hits)).length;
  const row = (ask: (typeof asks)[number]): Child[] => {
    const hits = ask.hits;
    const expanded = openHits.has(ask.id);
    return [
      el(
        "div",
        { class: "askrow", title: `Asked because (from web chat): ${ask.reason}` },
        el(
          "span",
          { class: `askkind askkind-${ask.kind}` },
          ask.kind === "search" ? "⌕" : ask.kind === "file" ? "▤" : "›",
        ),
        el("span", { class: "askrow-display trunc" }, ask.display),
        hits
          ? el(
              "button",
              {
                class: "linkbtn",
                type: "button",
                title: hits.length
                  ? "Show the hits; click one to attach that line"
                  : "No match; that answer travels too",
                onClick: () => {
                  if (expanded) openHits.delete(ask.id);
                  else openHits.add(ask.id);
                  renderAskbar();
                },
              },
              hits.length
                ? `${hits.length} hit${hits.length === 1 ? "" : "s"} ${expanded ? "▾" : "▸"}`
                : "no match",
            )
          : null,
        ask.canGrant
          ? el(
              "button",
              {
                class: "btn btn-sm btn-primary",
                type: "button",
                title: "Attach this file; it travels with the next message",
                onClick: () => post({ type: "grantAsk", id: ask.id }),
              },
              "Grant",
            )
          : null,
        ask.canSearch && !hits
          ? el(
              "button",
              {
                class: "btn btn-sm",
                type: "button",
                onClick: () => post({ type: "searchAsk", id: ask.id }),
              },
              "Search",
            )
          : null,
        el(
          "button",
          {
            class: "iconbtn",
            type: "button",
            title: "Refuse with a typed reason the model will see",
            onClick: () => void deny(ask.id),
          },
          "✕",
        ),
      ),
      hits && expanded && hits.length
        ? el(
            "div",
            { class: "askhits" },
            hits.slice(0, HITS_SHOWN).map((hit) =>
              el(
                "button",
                {
                  class: "askhit",
                  type: "button",
                  title: `Attach ${hit.path}:${hit.line}\n${hit.excerpt}`,
                  onClick: () =>
                    post({ type: "grantAskHit", id: ask.id, path: hit.path, line: hit.line }),
                },
                el("span", { class: "askhit-at trunc" }, `${hit.path}:${hit.line}`),
                el("span", { class: "askhit-excerpt trunc" }, hit.excerpt.trim()),
              ),
            ),
            hits.length > HITS_SHOWN
              ? el(
                  "span",
                  { class: "hint" },
                  `…and ${hits.length - HITS_SHOWN} more; all travel with the next message`,
                )
              : null,
          )
        : null,
    ];
  };
  fill(
    askbarHost,
    el(
      "div",
      { class: "askbar" },
      el(
        "div",
        { class: "askbar-head" },
        el(
          "button",
          {
            class: "askbar-title",
            type: "button",
            onClick: () => {
              askbarOpen = !askbarOpen;
              renderAskbar();
            },
          },
          `${askbarOpen ? "▾" : "▸"} The model asked for ${asks.length} thing${asks.length > 1 ? "s" : ""}`,
        ),
        el("span", { class: "spacer" }),
        actionable
          ? el(
              "button",
              {
                class: "btn btn-sm btn-primary",
                type: "button",
                title: "Grant every file ask and run every search. Nothing is sent until you send.",
                onClick: () => post({ type: "acceptAllAsks" }),
              },
              actionable > 1 ? `Accept all ${actionable}` : "Accept",
            )
          : el("span", { class: "hint" }, "Answers travel with your next message"),
      ),
      askbarOpen ? el("div", { class: "askbar-list" }, asks.map(row)) : null,
    ),
  );
  askbarHost.className = "askbar-wrap";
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
      menuItem(
        "Files and lines",
        "Attach source the model may read and patch",
        () => void gesture("attachFiles"),
      ),
      menuItem(
        "Skills",
        `${skills} attached · repository instructions`,
        () => void gesture("editSkills"),
      ),
      platform.lacks.has("importSkill")
        ? null
        : menuItem(
            "Import a skill…",
            "Copy a SKILL.md from anywhere into this repository",
            () => void gesture("importSkill"),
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
        () => void gesture("editTemplate"),
      ),
      menuItem(
        "Import Copilot Chat sessions",
        "Convert GitHub Copilot chats for this repository",
        () => post({ type: "importCopilotChat" }),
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
          { class: "btn", type: "button", onClick: () => void readClipboard() },
          "⇤ Read clipboard",
        ),
        el(
          "button",
          { class: "btn btn-primary", type: "button", onClick: () => void accept() },
          "Accept reply",
        ),
      ),
      el(
        "span",
        { class: "hint" },
        "Every reply is checked against the message it answers before anything is applied.",
      ),
    );
    return;
  }
  messageBox.placeholder = state.task.trim()
    ? "Follow up — sent with the task, which stays as it is"
    : "Describe what you want done…";
  const taskLine = state.task.trim()
    ? el(
        "div",
        { class: "composer-actions" },
        el("span", { class: "hint" }, "Task"),
        el("span", { class: "trunc", title: state.task }, state.task),
        el("span", { class: "spacer" }),
        el(
          "button",
          {
            class: "btn btn-ghost btn-sm",
            type: "button",
            title: "Change the standing goal every message carries",
            onClick: () =>
              textModal(
                "Task",
                "The standing goal every message carries. What you type below follows up on it without replacing it.",
                state?.task ?? "",
                "Describe what you want done",
                (next) => {
                  if (next.trim()) post({ type: "setTask", text: next.trim() });
                },
              ),
          },
          "edit",
        ),
      )
    : null;
  fill(
    composerHost,
    taskLine,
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
          onClick: () => void send(),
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

platform.subscribe(
  (next) => {
    // A newer state wins; a state for another session (a switch) always replaces the old one.
    // Versions count within one host process; a restarted host starts over, so a state from a
    // different instance always wins.
    if (
      state &&
      next.instance === state.instance &&
      next.version <= state.version &&
      next.session?.id === state.session?.id
    )
      return;
    state = next;
    const open = state.openTurns.length;
    if (open !== openCount) {
      // A new message going out, or a reply landing, retires whichever side the operator forced.
      openCount = open;
      mode = null;
    }
    render();
  },
  (next) => showNotice(next.text, next.tone),
);

render();
