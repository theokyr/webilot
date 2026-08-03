/**
 * The composer: the one place an operator types, and the one place a reply comes back in.
 *
 * The harness underneath still allocates turns, holds a writer lock, and gates every outbound
 * byte. None of that is this module's vocabulary. What it shows is a message box, the things
 * attached to the next message, and — once a message has gone out — somewhere to paste what the
 * chat said back. Turn identifiers appear only where they are the answer to a question the
 * operator asked, which is why the Turns panel exists and this does not mention it.
 *
 * Nothing here decides anything about the protocol. Sending posts the task and opens the same
 * disclosure gate every outbound copy passes; accepting posts the raw bytes untouched.
 */
import type { RequestPreview, SkillEntry, TemplateEntry, TemplateId } from "@webilot/server";
import { attempt, getJson, post } from "../api.js";
import { el, mount as fill, openModal, tokens, type Child } from "../dom.js";
import { setNotice, setPanel, snapshot, subscribe, ui } from "../state.js";
import { acceptRaw, buildGate, copyGate, mount as mountFeedback } from "./dock.js";
import { createSourceBrowser } from "./source-browser.js";

type Mode = "compose" | "reply";

const sourceBrowser = createSourceBrowser();

// Built once and never replaced: a repaint that swapped either box would drop the operator's
// caret and, in the reply box, the text a refusal is telling them to correct.
let messageBox: HTMLTextAreaElement;
let replyBox: HTMLTextAreaElement;
let head: HTMLElement;
let body: HTMLElement;
let foot: HTMLElement;
let menuHost: HTMLElement;

/** Null follows the session: a message out means reply, nothing out means compose. */
let override: Mode | null = null;
let openCount = -1;
let headKey = "";
let bodyKey = "";
let footKey = "";
let preview: RequestPreview | null = null;
let previewKey = "";
let previewSeq = 0;
let templateList: TemplateEntry[] = [];
let skillList: SkillEntry[] = [];
let menuOpen = false;

function mode(): Mode {
  if (override) return override;
  return (snapshot()?.openTurns.length ?? 0) > 0 ? "reply" : "compose";
}

/** Grows with the text up to a cap, the way every chat composer does. */
function autosize(box: HTMLTextAreaElement, max: number): void {
  box.style.setProperty("height", "auto");
  box.style.setProperty("height", `${Math.min(box.scrollHeight, max)}px`);
}

/* ── attachment menu ─────────────────────────────────────────────────────────────────────── */

function textModal(
  title: string,
  hint: string,
  value: string,
  placeholder: string,
  save: (next: string) => Promise<unknown>,
): void {
  openModal((close) => {
    const box = el("textarea", { class: "textarea", rows: 6, placeholder, spellcheck: false });
    box.value = value;
    return el(
      "div",
      { class: "stack" },
      el("h2", { class: "h3" }, title),
      el("p", { class: "hint" }, hint),
      box,
      el(
        "div",
        { class: "row right" },
        el("button", { class: "btn btn-ghost", type: "button", onClick: close }, "Cancel"),
        el(
          "button",
          {
            class: "btn btn-primary",
            type: "button",
            onClick: () => {
              close();
              void save(box.value);
            },
          },
          "Save",
        ),
      ),
    );
  });
}

function skillsModal(): void {
  const state = snapshot();
  if (!state) return;
  const available = skillList.length
    ? skillList.map((entry) => entry.name)
    : state.skills.available;
  const chosen = new Set(state.skills.selected.map((name) => name.toLowerCase()));
  openModal((close) =>
    el(
      "div",
      { class: "stack" },
      el("h2", { class: "h3" }, "Skills"),
      el(
        "p",
        { class: "hint" },
        "Repository instructions, read fresh from disk each time a message is sent. Choosing one does not authorize a patch to its file.",
      ),
      available.length
        ? el(
            "div",
            { class: "stack-tight" },
            ...available.map((name) =>
              el(
                "label",
                { class: "checkbox" },
                el("input", {
                  type: "checkbox",
                  checked: chosen.has(name.toLowerCase()),
                  onChange: (event) =>
                    void attempt(() =>
                      (event.currentTarget as HTMLInputElement).checked
                        ? post("/api/skills", { name })
                        : post("/api/skills/remove", { name }),
                    ),
                }),
                name,
              ),
            ),
          )
        : el("p", { class: "hint" }, "This repository declares no skills."),
      el(
        "div",
        { class: "row right" },
        el("button", { class: "btn btn-primary", type: "button", onClick: close }, "Done"),
      ),
    ),
  );
}

function templateModal(): void {
  const state = snapshot();
  if (!state) return;
  openModal((close) =>
    el(
      "div",
      { class: "stack" },
      el("h2", { class: "h3" }, "How should the model answer?"),
      el(
        "p",
        { class: "hint" },
        "Instruction text packed verbatim into every message this chat sends.",
      ),
      templateList.length
        ? el(
            "ul",
            { class: "list" },
            ...templateList.map((entry) =>
              el(
                "li",
                {
                  class: `list-item${entry.id === state.template ? " is-selected" : ""}`,
                },
                el(
                  "div",
                  { class: "row row-tight" },
                  el("span", { class: "list-item-title" }, entry.id),
                  el("span", { class: "spacer" }),
                  entry.id === state.template
                    ? el("span", { class: "badge badge-ok" }, "in use")
                    : el(
                        "button",
                        {
                          class: "btn btn-sm btn-ghost",
                          type: "button",
                          onClick: () => {
                            close();
                            void attempt(() =>
                              post("/api/session/template", { template: entry.id }),
                            );
                          },
                        },
                        "Use",
                      ),
                ),
                el("div", { class: "list-item-meta trunc" }, entry.text),
              ),
            ),
          )
        : el("div", { class: "skeleton" }),
      el(
        "div",
        { class: "row right" },
        el("button", { class: "btn btn-ghost", type: "button", onClick: close }, "Close"),
      ),
    ),
  );
}

/** Switches to the compaction instructions and sends through the same gate as any message. */
function compact(): void {
  void attempt(() => post("/api/session/template", { template: "compact" as TemplateId })).then(
    (ok) => {
      if (ok === undefined) return;
      setNotice(
        "This chat is set to ask for a compaction. Send it, paste the digest back, then pick your usual style again.",
      );
      buildGate();
    },
  );
}

function closeMenu(): void {
  if (!menuOpen) return;
  menuOpen = false;
  fill(menuHost);
  document.removeEventListener("click", onDocumentClick, true);
  document.removeEventListener("keydown", onMenuKey, true);
}

function onDocumentClick(event: MouseEvent): void {
  const target = event.target;
  if (target instanceof Node && menuHost.parentElement?.contains(target)) return;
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
    el("span", { class: "menu-item-label" }, label),
    el("span", { class: "menu-item-detail" }, detail),
  );
}

function openMenu(): void {
  const state = snapshot();
  if (!state?.hasSession) return;
  menuOpen = true;
  fill(
    menuHost,
    el(
      "div",
      { class: "menu", role: "menu" },
      menuItem("Files and lines", "Attach source the model may read and patch", () =>
        sourceBrowser.open(),
      ),
      menuItem("Skills", `${state.skills.selected.length} selected`, () => skillsModal()),
      menuItem("Acceptance criteria", `${state.acceptanceCriteria.length} listed`, () =>
        textModal(
          "Acceptance criteria",
          "One per line. They travel as a list, not as prose.",
          state.acceptanceCriteria.join("\n"),
          "The patch applies cleanly\nNo new dependency",
          (next) =>
            attempt(() =>
              post("/api/session/criteria", {
                criteria: next
                  .split("\n")
                  .map((line) => line.trim())
                  .filter(Boolean),
              }),
            ),
        ),
      ),
      menuItem("System prompt", state.systemPrompt ? "set" : "empty", () =>
        textModal(
          "System prompt",
          "A short standing instruction bound into every message. It carries no provider-granted authority; empty disables it.",
          state.systemPrompt,
          "Keep hunk counts exact.",
          (next) =>
            attempt(() => post("/api/session/system-prompt", { systemPrompt: next.trim() })),
        ),
      ),
      menuItem("Answer style", state.template, () => templateModal()),
      el("div", { class: "menu-sep" }),
      menuItem("Summarize this chat", "Ask for a digest that replaces the history", () =>
        compact(),
      ),
      menuItem("Hand off to a new chat", "Carry this work into a fresh conversation", () =>
        setPanel("handoff"),
      ),
      menuItem("Open setup", "Everything above, on one panel", () => setPanel("prompt")),
    ),
  );
  document.addEventListener("click", onDocumentClick, true);
  document.addEventListener("keydown", onMenuKey, true);
}

/* ── sending and accepting ───────────────────────────────────────────────────────────────── */

async function send(): Promise<void> {
  const state = snapshot();
  if (!state?.hasSession) return;
  const typed = messageBox.value.trim();
  if (!typed && !state.task.trim()) return;
  // Re-sending an unchanged task must not rewrite it: saving a task clears any carried
  // continuation, and an operator who only wanted the bytes again did not ask for that.
  if (typed && typed !== state.task) {
    const saved = await attempt(() => post("/api/session/task", { task: typed }));
    if (saved === undefined) return;
  }
  messageBox.value = "";
  ui.draft = "";
  autosize(messageBox, 260);
  override = null;
  buildGate();
}

async function accept(): Promise<void> {
  const raw = replyBox.value;
  if (!raw) return;
  if (await acceptRaw(raw)) {
    replyBox.value = "";
    ui.pasteBuffer = "";
    autosize(replyBox, 200);
    override = null;
  }
  render();
}

async function readClipboard(): Promise<void> {
  try {
    const raw = await navigator.clipboard.readText();
    replyBox.value = raw;
    ui.pasteBuffer = raw;
    autosize(replyBox, 200);
    replyBox.focus();
    render();
  } catch {
    setNotice("The browser would not read the clipboard. Paste into the box with Ctrl/⌘+V.");
  }
}

/* ── attached context ────────────────────────────────────────────────────────────────────── */

function renderHead(): void {
  const state = snapshot();
  if (!state?.hasSession) {
    if (headKey === "none") return;
    headKey = "none";
    return fill(head);
  }
  const key = JSON.stringify([
    state.selections,
    state.skills.selected,
    state.acceptanceCriteria.length,
    preview?.estimatedTokens ?? null,
    preview?.omitted.length ?? null,
  ]);
  if (key === headKey) return;
  headKey = key;
  const attached: Child[] = [
    ...state.selections.map((selection) =>
      el(
        "span",
        { class: "chip chip-source", title: `attached source · selection ${selection.index}` },
        el("span", { class: "trunc" }, selection.label),
        el(
          "button",
          {
            class: "chip-remove",
            type: "button",
            aria: { label: `Remove ${selection.label}` },
            onClick: () =>
              void attempt(() => post("/api/context/remove", { value: String(selection.index) })),
          },
          "×",
        ),
      ),
    ),
    ...state.skills.selected.map((name) =>
      el(
        "span",
        { class: "chip chip-instruction", title: "attached skill" },
        el("span", { class: "trunc" }, name),
        el(
          "button",
          {
            class: "chip-remove",
            type: "button",
            aria: { label: `Remove ${name}` },
            onClick: () => void attempt(() => post("/api/skills/remove", { name })),
          },
          "×",
        ),
      ),
    ),
  ];
  if (!attached.length && !preview) {
    fill(head);
    return;
  }
  fill(
    head,
    attached.length
      ? el("div", { class: "composer-chips" }, ...attached)
      : el("span", { class: "composer-chips-empty" }, "Nothing attached yet"),
    preview
      ? el(
          "span",
          {
            class: `pill ${preview.omitted.length ? "pill-warn" : "pill-muted"} num`,
            title: preview.omitted.length
              ? `${preview.omitted.length} attached items do not fit and would be left out whole`
              : "Estimated size of the next message, from a local heuristic",
          },
          preview.omitted.length
            ? `≈${tokens(preview.estimatedTokens)} tok · ${preview.omitted.length} won't fit`
            : `≈${tokens(preview.estimatedTokens)} tok`,
        )
      : null,
  );
}

async function refreshPreview(): Promise<void> {
  const state = snapshot();
  const seq = ++previewSeq;
  if (!state?.hasSession || !state.task.trim()) {
    preview = null;
    headKey = "";
    return renderHead();
  }
  try {
    const next = await getJson<RequestPreview>("/api/request/preview");
    if (seq !== previewSeq) return;
    preview = next;
  } catch {
    // The Setup panel states why packing was refused. A size pill that cannot be computed is
    // simply absent rather than wrong.
    if (seq !== previewSeq) return;
    preview = null;
  }
  headKey = "";
  renderHead();
}

/* ── the box ─────────────────────────────────────────────────────────────────────────────── */

function renderBody(): void {
  const state = snapshot();
  const open = state?.openTurns ?? [];
  const current = mode();
  const key = JSON.stringify([
    state?.hasSession ?? false,
    current,
    open.map((turn) => turn.turnId),
    state?.template ?? "",
  ]);
  if (key === bodyKey) return;
  bodyKey = key;
  if (!state?.hasSession) {
    fill(
      body,
      el(
        "div",
        { class: "composer-idle" },
        "Pick a chat on the left, or start a new one, to begin.",
      ),
    );
    return;
  }
  if (current === "reply") {
    fill(
      body,
      el(
        "div",
        { class: "composer-reply" },
        el(
          "div",
          { class: "composer-reply-head" },
          el("span", { class: "strong" }, "Paste the reply from your chat"),
          el("span", { class: "spacer" }),
          ...open.map((turn) =>
            el(
              "button",
              {
                class: "btn btn-sm btn-ghost",
                type: "button",
                title: "Copy that message again. Nothing new is created.",
                onClick: () => copyGate(turn.turnId),
              },
              open.length === 1 ? "⧉ Copy the message again" : `⧉ ${turn.turnId}`,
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
              class: "btn btn-sm btn-ghost",
              type: "button",
              onClick: () => {
                override = "compose";
                render();
                messageBox.focus();
              },
            },
            "Write another message instead",
          ),
          el("span", { class: "spacer" }),
          el(
            "button",
            { class: "btn btn-sm", type: "button", onClick: () => void readClipboard() },
            "⇤ Read clipboard",
          ),
          el(
            "button",
            // Never disabled from a keystroke: repainting this row to flip it would detach the
            // very box being typed into. An empty box is a no-op instead.
            { class: "btn btn-primary", type: "button", onClick: () => void accept() },
            "Accept reply",
          ),
        ),
      ),
    );
    return;
  }
  fill(
    body,
    el(
      "div",
      { class: "composer-box" },
      el(
        "div",
        { class: "composer-plus-wrap" },
        el(
          "button",
          {
            class: "composer-plus",
            type: "button",
            aria: { label: "Attach context", haspopup: "menu" },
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
          class: "composer-send",
          type: "button",
          aria: { label: "Send" },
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
              class: "btn btn-sm btn-ghost",
              type: "button",
              onClick: () => {
                override = "reply";
                render();
                replyBox.focus();
              },
            },
            open.length === 1
              ? "A message is still waiting for a reply — paste it"
              : `${open.length} messages are still waiting for replies — paste one`,
          ),
        )
      : null,
  );
}

function renderFoot(): void {
  const state = snapshot();
  const key = `${state?.hasSession ?? false}|${mode()}|${state?.repo.dirty ?? false}`;
  if (key === footKey) return;
  footKey = key;
  if (!state?.hasSession) return fill(foot);
  fill(
    foot,
    el(
      "span",
      { class: "hint" },
      mode() === "reply"
        ? "Every reply is checked against the message it answers before anything is applied."
        : "Sending copies this to your clipboard. Nothing is transmitted from here — you paste it into your chat yourself.",
    ),
  );
}

function render(): void {
  renderHead();
  renderBody();
  renderFoot();
  sourceBrowser.sync();
  // The reply box only exists once a message is out, so its enabled state is repainted with it.
  const state = snapshot();
  const key = state ? String(state.rev) : "";
  if (key !== previewKey) {
    previewKey = key;
    void refreshPreview();
  }
  const open = state?.openTurns.length ?? 0;
  if (open !== openCount) {
    openCount = open;
    // A new message going out, or a reply landing, retires whichever side the operator forced.
    override = null;
    bodyKey = "";
    renderBody();
  }
}

export function mount(host: HTMLElement): void {
  head = el("div", { class: "composer-head" });
  body = el("div", { class: "composer-main" });
  foot = el("div", { class: "composer-foot" });
  menuHost = el("div", { class: "menu-host" });
  const feedback = el("div", { class: "composer-feedback" });

  messageBox = el("textarea", {
    class: "textarea composer-input",
    id: "composer-input",
    rows: 1,
    placeholder: "Describe what you want done…",
    onInput: () => {
      ui.draft = messageBox.value;
      autosize(messageBox, 260);
    },
    onKeyDown: (event) => {
      // Enter sends and Shift+Enter breaks the line, as every chat composer does. The modifier
      // form keeps working for anyone who learned it here first.
      if (event.key !== "Enter" || event.shiftKey) return;
      event.preventDefault();
      void send();
    },
  });
  replyBox = el("textarea", {
    class: "textarea composer-paste",
    rows: 4,
    placeholder: "Paste the model's reply — Ctrl/⌘+Enter accepts it",
    spellcheck: false,
    autocomplete: "off",
    onInput: () => {
      ui.pasteBuffer = replyBox.value;
      autosize(replyBox, 200);
    },
    // Plain text at the exact bytes the operator copied, so no rich-text coercion can reach the
    // buffer that is posted: the raw artifact must be what they actually pasted.
    onPaste: (event) => {
      const raw = event.clipboardData?.getData("text/plain");
      if (raw === undefined) return;
      event.preventDefault();
      replyBox.setRangeText(raw, replyBox.selectionStart, replyBox.selectionEnd, "end");
      ui.pasteBuffer = replyBox.value;
      autosize(replyBox, 200);
    },
    onKeyDown: (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) void accept();
    },
  });
  messageBox.value = ui.draft;
  replyBox.value = ui.pasteBuffer;

  fill(host, head, body, feedback, foot);
  mountFeedback(feedback);
  subscribe(render);
  render();
  void (async () => {
    try {
      templateList = await getJson<TemplateEntry[]>("/api/templates");
      skillList = await getJson<SkillEntry[]>("/api/skills");
    } catch {
      /* the menu falls back to what the snapshot already reports */
    }
  })();
}
