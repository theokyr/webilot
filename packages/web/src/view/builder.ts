/**
 * The prompt builder: everything that decides what a request will contain, and a live preview of
 * what packing that request would produce — with no turn allocated.
 *
 * Nothing here decides anything. The template text, the packed bytes of a file, the token counts,
 * the ordering, the derived allowedPaths and the secret-scan warnings are all read from the
 * harness; this module posts operator intent and draws the answer.
 */

import type {
  FilePreview,
  RequestPreview,
  Selection,
  SkillEntry,
  TemplateEntry,
  TemplateId,
} from "@webilot/server";
import { attempt, getJson, post } from "../api.js";
import { bytes, el, mount as replace, openModal, tokens } from "../dom.js";
import { setNotice, snapshot, subscribe } from "../state.js";

const FILE_LIMIT = 200;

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
  let fileList: string[] = [];
  let fileNote = "";
  let preview: RequestPreview | null = null;
  let previewNote = "";
  let previewKey = "";
  let previewSeq = 0;
  let panelKey = "";
  let opened: TemplateId | null = null;
  let serverTask = "";
  let serverCriteria = "";
  let filesTimer = 0;

  const results = el("div", { class: "stack-tight" });
  const previewBox = el("div", { class: "stack-tight" });
  const taskMark = el("span", { class: "badge" }, "saved");
  const criteriaMark = el("span", { class: "badge" }, "saved");

  const taskBox = el("textarea", {
    class: "textarea",
    rows: 5,
    placeholder: "What should the model do? One paragraph is usually enough.",
    onInput: () => marks(),
    onKeyDown: (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) void saveTask();
    },
  });
  const criteriaBox = el("textarea", {
    class: "textarea",
    rows: 4,
    spellcheck: false,
    placeholder: "One acceptance criterion per line",
    onInput: () => marks(),
    onKeyDown: (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) void saveCriteria();
    },
  });
  const filterBox = el("input", {
    class: "input input-sm input-mono",
    placeholder: "filter tracked files",
    spellcheck: false,
    autocomplete: "off",
    onInput: () => {
      clearTimeout(filesTimer);
      filesTimer = setTimeout(() => void loadFiles(), 160);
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
    taskMark.className = taskDirty ? "badge badge-warn" : "badge";
    taskMark.textContent = taskDirty ? "unsaved" : "saved";
    criteriaMark.className = criteriaDirty ? "badge badge-warn" : "badge";
    criteriaMark.textContent = criteriaDirty ? "unsaved" : "saved";
  }

  async function saveTask(): Promise<void> {
    if (taskBox.value === serverTask) return setNotice("The task is unchanged.");
    await attempt(() => post("/api/session/task", { task: taskBox.value }));
  }
  async function saveCriteria(): Promise<void> {
    if (criteriaLines().join("\n") === serverCriteria)
      return setNotice("The acceptance criteria are unchanged.");
    await attempt(() => post("/api/session/criteria", { criteria: criteriaLines() }));
  }

  async function loadFiles(): Promise<void> {
    const query = filterBox.value.trim();
    try {
      fileList = await getJson<string[]>(
        `/api/files?q=${encodeURIComponent(query)}&limit=${FILE_LIMIT}`,
      );
      fileNote = "";
    } catch (cause) {
      fileList = [];
      fileNote = reason(cause);
    }
    paintFiles();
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

  function addSelection(spec: string): void {
    void attempt(() => post("/api/context", { spec }));
  }

  /** Shows the exact bytes the packer would emit for a path and range before anything selects it. */
  function inspect(path: string): void {
    openModal((close) => {
      const body = el("div", { class: "stack-tight" }, el("div", { class: "skeleton" }));
      const start = el("input", {
        class: "input input-sm",
        placeholder: "start line",
        spellcheck: false,
        autocomplete: "off",
        onChange: () => void load(),
      });
      const end = el("input", {
        class: "input input-sm",
        placeholder: "end line (blank runs to EOF)",
        spellcheck: false,
        autocomplete: "off",
        onChange: () => void load(),
      });
      const spec = (): string =>
        start.value.trim() ? `${path}:${start.value.trim()}-${end.value.trim()}` : path;
      async function load(): Promise<void> {
        const query = new URLSearchParams({ path });
        if (start.value.trim()) {
          query.set("start", start.value.trim());
          query.set("end", end.value.trim());
        }
        try {
          const file = await getJson<FilePreview>(`/api/file?${query.toString()}`);
          replace(
            body,
            el(
              "div",
              { class: "row row-tight" },
              el("span", { class: "badge badge-verified" }, "exact packed bytes"),
              el("span", { class: "path trunc" }, file.label),
              el("span", { class: "spacer" }),
              el("span", { class: "num dim" }, `≈${tokens(file.estimatedTokens)} tok`),
            ),
            el("pre", { class: "pre" }, file.content),
            el(
              "p",
              { class: "hint" },
              "The [[webilot:eof …]] sentinel is part of the item: it records whether the source ended with a newline, which unified-diff matching distinguishes.",
            ),
          );
        } catch (cause) {
          replace(body, el("div", { class: "field-error" }, reason(cause)));
        }
      }
      void load();
      return el(
        "div",
        { class: "stack" },
        el("h2", { class: "h3 path" }, path),
        el(
          "div",
          { class: "row row-tight" },
          el("span", { class: "label" }, "lines"),
          start,
          end,
          el("span", { class: "spacer" }),
          el(
            "button",
            { class: "btn btn-sm btn-ghost", type: "button", onClick: () => void load() },
            "Reload",
          ),
        ),
        body,
        el(
          "div",
          { class: "row right" },
          el("button", { class: "btn btn-ghost", type: "button", onClick: close }, "Close"),
          el(
            "button",
            {
              class: "btn btn-primary",
              type: "button",
              onClick: () => {
                const value = spec();
                close();
                addSelection(value);
              },
            },
            "Add to context",
          ),
        ),
      );
    });
  }

  function paintFiles(): void {
    replace(
      results,
      fileNote ? el("div", { class: "field-error" }, fileNote) : null,
      fileList.length
        ? el(
            "ul",
            { class: "list" },
            ...fileList.map((path) =>
              el(
                "li",
                { class: "list-item" },
                el(
                  "div",
                  { class: "row row-tight" },
                  el(
                    "button",
                    {
                      class: "list-item-title path trunc",
                      type: "button",
                      title: "Preview the exact packed bytes and pick a line range",
                      onClick: () => inspect(path),
                    },
                    path,
                  ),
                  el("span", { class: "spacer" }),
                  el(
                    "button",
                    {
                      class: "btn btn-sm btn-ghost",
                      type: "button",
                      title: "Select the whole file as source context",
                      onClick: () => addSelection(path),
                    },
                    "+ whole",
                  ),
                ),
              ),
            ),
          )
        : fileNote
          ? null
          : empty(
              "No tracked file matches",
              "The list comes from git ls-files in this repository.",
            ),
      fileList.length >= FILE_LIMIT
        ? el("p", { class: "hint" }, `Showing the first ${FILE_LIMIT}; narrow the filter.`)
        : null,
    );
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
      el("span", { class: "trunc" }, selection.label),
      el(
        "button",
        {
          class: "chip-remove",
          type: "button",
          title: "Remove this selection",
          onClick: () =>
            void attempt(() => post("/api/context/remove", { value: String(selection.index) })),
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
        empty("No session is open", "Create or resume a session in the left rail."),
      );
    }
    if (state.task !== serverTask || state.acceptanceCriteria.join("\n") !== serverCriteria) {
      serverTask = state.task;
      serverCriteria = state.acceptanceCriteria.join("\n");
      if (document.activeElement !== taskBox) taskBox.value = serverTask;
      if (document.activeElement !== criteriaBox) criteriaBox.value = serverCriteria;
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
    ]);
    if (key === panelKey) return;
    panelKey = key;
    replace(
      host,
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
        "Task",
        "Saving a task also clears any carried continuation, so a partial reply written for an abandoned task cannot ride into the next request.",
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
              onClick: () => {
                taskBox.value = serverTask;
                marks();
              },
            },
            "Revert",
          ),
          el(
            "button",
            { class: "btn btn-sm btn-primary", type: "button", onClick: () => void saveTask() },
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
              onClick: () => {
                criteriaBox.value = serverCriteria;
                marks();
              },
            },
            "Revert",
          ),
          el(
            "button",
            { class: "btn btn-sm btn-primary", type: "button", onClick: () => void saveCriteria() },
            "Save",
          ),
        ),
        criteriaBox,
      ),
      section(
        "Source context",
        "Selected source is the only thing that authorizes a patch path.",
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
        el("div", { class: "row row-tight" }, filterBox),
        results,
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
    await loadFiles();
  }

  subscribe(render);
  render();
  void boot();
}
