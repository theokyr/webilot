/**
 * The prompt builder: everything that decides what a request will contain, and a live preview of
 * what packing that request would produce — with no turn allocated.
 *
 * Nothing here decides anything. The template text, the packed bytes of a file, the token counts,
 * the ordering, the derived allowedPaths and the secret-scan warnings are all read from the
 * harness; this module posts operator intent and draws the answer.
 */

import type {
  RequestPreview,
  Selection,
  SkillEntry,
  TemplateEntry,
  TemplateId,
} from "@webilot/server";
import { attempt, getJson, post } from "../api.js";
import { bytes, el, mount as replace, tokens } from "../dom.js";
import { setNotice, snapshot, subscribe } from "../state.js";
import { createSourceBrowser } from "./source-browser.js";

function reason(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function section(title: string, hint: string, ...children: (Node | null)[]): HTMLElement {
  return el(
    "section",
    { class: "stack-tight" },
    el("h3", { class: "h3" }, title),
    hint ? el("p", { class: "hint" }, hint) : null,
    ...children,
  );
}

function chip(kind: string, label: string, count: number, omitted: boolean): HTMLElement {
  return el(
    "span",
    {
      class: `chip chip-${kind}${omitted ? " chip-omitted" : ""}`,
      title: `${kind} item, ${count} estimated tokens${omitted ? ", omitted by the budget" : ""}`,
    },
    el("span", { class: "chip-kind" }, kind),
    el("span", { class: "trunc" }, label),
    el("span", { class: "num dim" }, tokens(count)),
  );
}

function empty(title: string, hint: string): HTMLElement {
  return el(
    "div",
    { class: "empty" },
    el("div", { class: "empty-title" }, title),
    el("div", { class: "empty-hint" }, hint),
  );
}

export function mount(host: HTMLElement): void {
  let templateList: TemplateEntry[] = [];
  let skillList: SkillEntry[] = [];
  let preview: RequestPreview | null = null;
  let previewNote = "";
  let previewKey = "";
  let previewSeq = 0;
  let panelKey = "";
  let opened: TemplateId | null = null;
  let serverTask = "";
  let serverCriteria = "";
  let serverSystemPrompt = "";

  const sourceBrowser = createSourceBrowser();
  const previewBox = el("div", { class: "stack-tight" });
  const taskMark = el("span", { class: "badge" }, "saved");
  const criteriaMark = el("span", { class: "badge" }, "saved");
  const systemPromptMark = el("span", { class: "badge" }, "saved");

  /**
   * Leaving a field commits it. The explicit Save button stays, because it says what happened and
   * reports refusals, but an operator who typed a task and clicked into the source browser should
   * not find an unsaved box behind them. Reverting is the one exception: mousedown moves focus
   * before the click lands, so a blur save would commit the very text Revert is about to discard.
   */
  const leaving = (event: FocusEvent, save: () => Promise<void>): void => {
    const to = event.relatedTarget;
    if (to instanceof HTMLElement && to.dataset.revert !== undefined) return;
    void save();
  };

  const taskBox = el("textarea", {
    class: "textarea",
    rows: 5,
    placeholder: "What should the model do? One paragraph is usually enough.",
    onInput: () => marks(),
    onBlur: (event) => leaving(event, saveTask),
    onKeyDown: (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) void saveTask(false);
    },
  });
  const criteriaBox = el("textarea", {
    class: "textarea",
    rows: 4,
    spellcheck: false,
    placeholder: "One acceptance criterion per line",
    onInput: () => marks(),
    onBlur: (event) => leaving(event, saveCriteria),
    onKeyDown: (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) void saveCriteria(false);
    },
  });
  const systemPromptBox = el("textarea", {
    class: "textarea",
    rows: 3,
    maxLength: 2000,
    spellcheck: false,
    placeholder: "Empty disables the request-level system prompt.",
    onInput: () => marks(),
    onBlur: (event) => leaving(event, saveSystemPrompt),
    onKeyDown: (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) void saveSystemPrompt(false);
    },
  });
  const criteriaLines = (): string[] =>
    criteriaBox.value
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");

  function marks(): void {
    const taskDirty = taskBox.value !== serverTask;
    const criteriaDirty = criteriaLines().join("\n") !== serverCriteria;
    const systemPromptDirty = systemPromptBox.value.trim() !== serverSystemPrompt;
    taskMark.className = taskDirty ? "badge badge-warn" : "badge";
    taskMark.textContent = taskDirty ? "unsaved" : "saved";
    criteriaMark.className = criteriaDirty ? "badge badge-warn" : "badge";
    criteriaMark.textContent = criteriaDirty ? "unsaved" : "saved";
    systemPromptMark.className = systemPromptDirty ? "badge badge-warn" : "badge";
    systemPromptMark.textContent = systemPromptDirty ? "unsaved" : "saved";
  }

  // `quiet` is set by the blur path: an unchanged field the operator merely tabbed through is
  // not news, while pressing Save on one is.
  async function saveTask(quiet = true): Promise<void> {
    if (taskBox.value === serverTask)
      return quiet ? undefined : setNotice("The task is unchanged.");
    await attempt(() => post("/api/session/task", { task: taskBox.value }));
  }
  async function saveCriteria(quiet = true): Promise<void> {
    if (criteriaLines().join("\n") === serverCriteria)
      return quiet ? undefined : setNotice("The acceptance criteria are unchanged.");
    await attempt(() => post("/api/session/criteria", { criteria: criteriaLines() }));
  }
  async function saveSystemPrompt(quiet = true): Promise<void> {
    const value = systemPromptBox.value.trim();
    if (value === serverSystemPrompt)
      return quiet ? undefined : setNotice("The system prompt is unchanged.");
    await attempt(() => post("/api/session/system-prompt", { systemPrompt: value }));
  }

  async function refreshPreview(): Promise<void> {
    const state = snapshot();
    const seq = ++previewSeq;
    if (!state?.hasSession || !state.task.trim()) {
      preview = null;
      previewNote = "";
      return paintPreview();
    }
    try {
      const next = await getJson<RequestPreview>("/api/request/preview");
      if (seq !== previewSeq) return;
      preview = next;
      previewNote = "";
    } catch (cause) {
      if (seq !== previewSeq) return;
      // The engine's own sentence — "Required context does not fit: …" — is the whole answer.
      preview = null;
      previewNote = reason(cause);
    }
    paintPreview();
  }

  function paintPreview(): void {
    const state = snapshot();
    if (!state?.hasSession)
      return replace(previewBox, empty("No session", "Open a session to preview packing."));
    if (!state.task.trim())
      return replace(
        previewBox,
        empty("Nothing to pack yet", "Set a task; the packer needs one before it will run."),
      );
    if (previewNote)
      return replace(
        previewBox,
        el(
          "div",
          { class: "banner banner-danger", role: "status" },
          el("span", { class: "banner-title" }, "packing refused"),
          el("span", { class: "banner-body" }, previewNote),
        ),
      );
    if (!preview) return replace(previewBox, el("div", { class: "skeleton" }));
    const packed = preview;
    const items = packed.included.reduce((sum, item) => sum + item.estimatedTokens, 0);
    const dropped = packed.omitted.reduce((sum, item) => sum + item.estimatedTokens, 0);
    // The token capacity itself is not reported over the wire, so the meter measures the one
    // ratio that is derivable: how much of the context this request asked for actually fits.
    // A full bar means everything was packed, not that the budget is exhausted.
    const asked = items + dropped;
    const share = asked > 0 ? Math.round((items / asked) * 100) : 0;
    replace(
      previewBox,
      el(
        "div",
        {
          class: `meter meter-lg${packed.omitted.length ? " is-warn" : ""}`,
          title:
            "Share of the selected context that fits. Full is good; amber means items were dropped.",
        },
        el("div", { class: "meter-fill", style: { width: `${share}%` } }),
      ),
      el(
        "div",
        { class: "meter-label" },
        el("span", null, `≈${tokens(items)} of ≈${tokens(asked)} context tok packed`),
        el(
          "span",
          null,
          `${bytes(packed.bytes)} · ${packed.included.length} in · ${packed.omitted.length} out`,
        ),
      ),
      el(
        "div",
        { class: "kv" },
        el("span", { class: "kv-key" }, "packed context"),
        el("span", { class: "kv-value num" }, `≈${items} tok`),
        el("span", { class: "kv-key" }, "envelope + reply reserve"),
        el("span", { class: "kv-value num" }, `≈${packed.estimatedTokens - items} tok`),
        el("span", { class: "kv-key" }, "counted against the budget"),
        el("span", { class: "kv-value num" }, `≈${packed.estimatedTokens} tok`),
        el("span", { class: "kv-key" }, "next build"),
        el("span", { class: "kv-value num" }, `turn ${packed.turnId} — previewing allocates none`),
      ),
      ...packed.secretWarnings.map((warning) =>
        el(
          "div",
          { class: "banner banner-warn", role: "status" },
          el("span", { class: "banner-title" }, "possible secret"),
          el("span", { class: "banner-body" }, warning),
        ),
      ),
      el("div", { class: "label" }, "included, in packing order"),
      el(
        "div",
        { class: "row row-tight" },
        ...packed.included.map((item) => chip(item.kind, item.label, item.estimatedTokens, false)),
      ),
      packed.omitted.length
        ? el(
            "div",
            { class: "stack-tight" },
            el("div", { class: "label" }, "omitted whole — the budget never cuts an item"),
            el(
              "div",
              { class: "row row-tight" },
              ...packed.omitted.map((item) =>
                chip(item.kind, item.label, item.estimatedTokens, true),
              ),
            ),
          )
        : null,
      el(
        "div",
        { class: "row row-tight" },
        el("span", { class: "badge badge-verified" }, "derived locally"),
        el("span", { class: "label" }, "allowedPaths"),
      ),
      packed.allowedPaths.length
        ? el(
            "div",
            { class: "row row-tight" },
            ...packed.allowedPaths.map((path) => el("span", { class: "path" }, path)),
          )
        : el(
            "p",
            { class: "hint" },
            "Empty: no source item is packed, so any patch action would be refused.",
          ),
      el(
        "p",
        { class: "hint" },
        "Token counts are estimates from a local heuristic, not the provider's tokenizer. Only source items authorize a path; instruction and evidence items authorize nothing.",
      ),
    );
  }

  function templateRow(entry: TemplateEntry, current: TemplateId): HTMLElement {
    const shown = opened === entry.id;
    return el(
      "li",
      { class: `list-item${entry.id === current ? " is-selected" : ""}` },
      el(
        "div",
        { class: "row row-tight" },
        el(
          "button",
          {
            class: "list-item-title",
            type: "button",
            title: "Show the full instruction text",
            onClick: () => {
              opened = shown ? null : entry.id;
              panelKey = "";
              paint();
            },
          },
          `${shown ? "▾" : "▸"} ${entry.id}`,
        ),
        el("span", { class: "spacer" }),
        entry.id === current
          ? el("span", { class: "badge badge-ok" }, "in use")
          : el(
              "button",
              {
                class: "btn btn-sm btn-ghost",
                type: "button",
                onClick: () =>
                  void attempt(() => post("/api/session/template", { template: entry.id })),
              },
              "Use",
            ),
      ),
      shown ? el("pre", { class: "pre" }, entry.text) : null,
    );
  }

  function selectionChip(selection: Selection): HTMLElement {
    return el(
      "span",
      { class: "chip chip-source", title: `selection ${selection.index}` },
      el("span", { class: "chip-kind" }, "source"),
      el("span", { class: "trunc" }, selection.label),
      el(
        "button",
        {
          class: "chip-remove",
          type: "button",
          aria: { label: `Remove ${selection.label}` },
          onClick: (event) => {
            const button = event.currentTarget as HTMLButtonElement;
            if (button.disabled) return;
            button.disabled = true;
            void attempt(() =>
              post("/api/context/remove", { value: String(selection.index) }),
            ).finally(() => {
              if (button.isConnected) button.disabled = false;
            });
          },
        },
        "×",
      ),
    );
  }

  function skillRow(name: string, selected: boolean): HTMLElement {
    return el(
      "label",
      { class: "checkbox" },
      el("input", {
        type: "checkbox",
        checked: selected,
        onChange: () =>
          void attempt(() =>
            selected ? post("/api/skills/remove", { name }) : post("/api/skills", { name }),
          ),
      }),
      name,
    );
  }

  function paint(): void {
    const state = snapshot();
    if (!state?.hasSession) {
      const key = "no-session";
      if (key === panelKey) return;
      panelKey = key;
      return replace(
        host,
        empty("No session is open", "Pick one on the left, or start a new chat."),
      );
    }
    if (
      state.task !== serverTask ||
      state.acceptanceCriteria.join("\n") !== serverCriteria ||
      state.systemPrompt !== serverSystemPrompt
    ) {
      serverTask = state.task;
      serverCriteria = state.acceptanceCriteria.join("\n");
      serverSystemPrompt = state.systemPrompt;
      if (document.activeElement !== taskBox) taskBox.value = serverTask;
      if (document.activeElement !== criteriaBox) criteriaBox.value = serverCriteria;
      if (document.activeElement !== systemPromptBox) systemPromptBox.value = serverSystemPrompt;
      marks();
    }
    const available = skillList.length
      ? skillList.map((entry) => entry.name)
      : state.skills.available;
    const chosen = new Set(state.skills.selected.map((name) => name.toLowerCase()));
    const key = JSON.stringify([
      state.template,
      state.selections,
      available,
      [...chosen],
      templateList.map((entry) => entry.id),
      opened,
      serverTask,
      serverCriteria,
      serverSystemPrompt,
    ]);
    if (key === panelKey) return;
    panelKey = key;
    replace(
      host,
      section(
        "System prompt",
        "A short optional instruction embedded in and digest-bound to each request. It has no provider-granted system-role authority; clear it to disable it.",
        el(
          "div",
          { class: "row row-tight" },
          el("span", { class: "field-label" }, "request instruction"),
          systemPromptMark,
          el("span", { class: "spacer" }),
          el(
            "button",
            {
              class: "btn btn-sm btn-ghost",
              type: "button",
              // Named so the blur handler can tell a discard from a commit; see `leaving`.
              data: { revert: "1" },
              onClick: () => {
                systemPromptBox.value = serverSystemPrompt;
                marks();
              },
            },
            "Revert",
          ),
          el(
            "button",
            {
              class: "btn btn-sm btn-primary",
              type: "button",
              onClick: () => void saveSystemPrompt(false),
            },
            "Save",
          ),
        ),
        systemPromptBox,
      ),
      section(
        "Template",
        "Instruction text, packed verbatim into every request this session builds.",
        templateList.length
          ? el(
              "ul",
              { class: "list" },
              ...templateList.map((entry) => templateRow(entry, state.template)),
            )
          : el("div", { class: "skeleton" }),
      ),
      section(
        "Message",
        "What the next message will ask for. The composer writes this when you send; editing it here is for a long task you would rather not retype. Saving it also clears any carried continuation, so a partial reply written for an abandoned task cannot ride into the next message.",
        el(
          "div",
          { class: "row row-tight" },
          el("span", { class: "field-label" }, "task"),
          taskMark,
          el("span", { class: "spacer" }),
          el(
            "button",
            {
              class: "btn btn-sm btn-ghost",
              type: "button",
              // Named so the blur handler can tell a discard from a commit; see `leaving`.
              data: { revert: "1" },
              onClick: () => {
                taskBox.value = serverTask;
                marks();
              },
            },
            "Revert",
          ),
          el(
            "button",
            {
              class: "btn btn-sm btn-primary",
              type: "button",
              onClick: () => void saveTask(false),
            },
            "Save",
          ),
        ),
        taskBox,
      ),
      section(
        "Acceptance criteria",
        "One per line. They ride in the envelope as a list, not as prose.",
        el(
          "div",
          { class: "row row-tight" },
          el("span", { class: "field-label" }, "criteria"),
          criteriaMark,
          el("span", { class: "spacer" }),
          el(
            "button",
            {
              class: "btn btn-sm btn-ghost",
              type: "button",
              // Named so the blur handler can tell a discard from a commit; see `leaving`.
              data: { revert: "1" },
              onClick: () => {
                criteriaBox.value = serverCriteria;
                marks();
              },
            },
            "Revert",
          ),
          el(
            "button",
            {
              class: "btn btn-sm btn-primary",
              type: "button",
              onClick: () => void saveCriteria(false),
            },
            "Save",
          ),
        ),
        criteriaBox,
      ),
      section(
        "Source context",
        "Selected source is staged for the next message and is the only thing that authorizes a patch path. Building consumes it: the request carries the bytes, and this list starts empty for the turn after.",
        el(
          "div",
          { class: "row row-tight" },
          el(
            "button",
            {
              id: "source-browser-trigger",
              class: "btn btn-primary",
              type: "button",
              onClick: () => sourceBrowser.open(),
            },
            "Browse files and lines",
          ),
          el(
            "span",
            { class: "hint" },
            "Choose several independent regions from the same file when needed.",
          ),
        ),
        state.selections.length
          ? el("div", { class: "row row-tight" }, ...state.selections.map(selectionChip))
          : el("p", { class: "hint" }, "Nothing selected; a patch would have no authorized path."),
        state.selections.length
          ? el(
              "div",
              { class: "row row-tight" },
              el(
                "button",
                {
                  class: "btn btn-sm btn-ghost",
                  type: "button",
                  onClick: () => void attempt(() => post("/api/context/clear")),
                },
                "Clear all",
              ),
            )
          : null,
      ),
      section(
        "Skills",
        "Repository skills, loaded afresh at build time and packed as priority-100 instruction context. Selecting one does not authorize its path.",
        available.length
          ? el(
              "div",
              { class: "stack-tight" },
              ...available.map((name) => skillRow(name, chosen.has(name.toLowerCase()))),
            )
          : el("p", { class: "hint" }, "This repository declares no skills."),
      ),
      section(
        "Packing preview",
        "What a build would pack right now. Reading this allocates no turn and writes no artifact.",
        el(
          "div",
          { class: "row row-tight" },
          el("span", { class: "spacer" }),
          el(
            "button",
            {
              class: "btn btn-sm btn-ghost",
              type: "button",
              onClick: () => {
                previewKey = "";
                void refreshPreview();
              },
            },
            "Refresh",
          ),
        ),
        previewBox,
      ),
    );
  }

  function render(): void {
    paint();
    sourceBrowser.sync();
    const state = snapshot();
    const key = state ? `${state.rev}` : "";
    if (key === previewKey) return;
    previewKey = key;
    void refreshPreview();
  }

  async function boot(): Promise<void> {
    try {
      templateList = await getJson<TemplateEntry[]>("/api/templates");
      skillList = await getJson<SkillEntry[]>("/api/skills");
    } catch (cause) {
      setNotice(`The prompt builder could not read its catalogues: ${reason(cause)}`);
    }
    panelKey = "";
    paint();
  }

  subscribe(render);
  render();
  void boot();
}
