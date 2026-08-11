import type { FilePreview, Selection } from "@webilot/server";
import { attempt, getJson, post } from "../api.js";
import { el, mount, openModal, tokens } from "../dom.js";
import { snapshot } from "../state.js";
import {
  buildFileTree,
  decodeFilePreview,
  draftRange,
  selectionCoversLine,
  selectionsForPath,
  type DecodedPreview,
  type DirectoryNode,
  type TreeNode,
} from "./source-browser-model.js";

const FILE_LIMIT = 2000;
const PREVIEW_LINE_LIMIT = 2000;
const PREVIEW_LINE_CHARACTER_LIMIT = 4000;

const say = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

function ancestors(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/"));
}

function savedSelections(): readonly Selection[] {
  return snapshot()?.selections ?? [];
}

function selectedDescription(path: string): string {
  const selected = selectionsForPath(savedSelections(), path);
  if (!selected.length) return "";
  if (selected.some((selection) => selection.start === undefined)) return "whole";
  return `${selected.length} ${selected.length === 1 ? "region" : "regions"}`;
}

export interface SourceBrowser {
  open(): void;
  sync(): void;
}

/**
 * A long-lived source browser controller. Its DOM may live in a modal, but active path, tree
 * expansion, and filter survive inspector repaints and closing/reopening the browser.
 */
export function createSourceBrowser(): SourceBrowser {
  let opened = false;
  let filePaths: string[] = [];
  let fileError = "";
  let fileLoading = false;
  let fileSeq = 0;
  let filter = "";
  let activePath = "";
  const expanded = new Set<string>();
  let initialExpansion = false;
  let preview: FilePreview | null = null;
  let decoded: DecodedPreview | null = null;
  let previewError = "";
  let previewSeq = 0;
  let anchor: number | null = null;
  let active: number | null = null;
  let focusedLine = 1;

  let treeHost: HTMLElement | null = null;
  let viewerHost: HTMLElement | null = null;
  let regionHost: HTMLElement | null = null;
  let draftHost: HTMLElement | null = null;
  let lineRows: HTMLElement[] = [];
  let lineButtons: HTMLButtonElement[] = [];

  function includeInitialExpansion(): void {
    if (initialExpansion) return;
    initialExpansion = true;
    for (const selection of savedSelections())
      for (const path of ancestors(selection.path)) expanded.add(path);
  }

  async function loadFiles(): Promise<void> {
    const seq = ++fileSeq;
    fileLoading = true;
    fileError = "";
    paintTree();
    try {
      const paths = await getJson<string[]>(
        `/api/files?q=${encodeURIComponent(filter)}&limit=${FILE_LIMIT}`,
      );
      if (seq !== fileSeq) return;
      filePaths = paths;
    } catch (cause) {
      if (seq !== fileSeq) return;
      filePaths = [];
      fileError = say(cause);
    } finally {
      if (seq === fileSeq) {
        fileLoading = false;
        paintTree();
      }
    }
  }

  function selectionCount(node: TreeNode): number {
    if (node.kind === "file") return selectionsForPath(savedSelections(), node.path).length;
    return node.children.reduce((sum, child) => sum + selectionCount(child), 0);
  }

  function directoryNode(node: DirectoryNode): HTMLElement {
    const forcedOpen = filter !== "";
    const isExpanded = forcedOpen || expanded.has(node.path);
    const count = selectionCount(node);
    return el(
      "li",
      { class: "source-tree-item" },
      el(
        "button",
        {
          class: "source-tree-row source-tree-directory",
          type: "button",
          disabled: forcedOpen,
          aria: {
            expanded: String(isExpanded),
            label: `${forcedOpen ? `${node.name}, expanded while filtering` : `${isExpanded ? "Collapse" : "Expand"} ${node.name}`}${count ? `, ${count} selected regions within` : ""}`,
          },
          onClick: () => {
            if (forcedOpen) return;
            if (expanded.has(node.path)) expanded.delete(node.path);
            else expanded.add(node.path);
            paintTree();
          },
        },
        el(
          "span",
          { class: "source-tree-chevron", aria: { hidden: "true" } },
          isExpanded ? "▾" : "▸",
        ),
        el("span", { class: "source-tree-name trunc" }, node.name),
        count ? el("span", { class: "count" }, count) : null,
      ),
      isExpanded ? el("ul", { class: "source-tree-group" }, ...node.children.map(treeNode)) : null,
    );
  }

  function treeNode(node: TreeNode): HTMLElement {
    if (node.kind === "directory") return directoryNode(node);
    const description = selectedDescription(node.path);
    return el(
      "li",
      { class: "source-tree-item" },
      el(
        "button",
        {
          class: `source-tree-row source-tree-file${node.path === activePath ? " is-active" : ""}`,
          type: "button",
          title: node.path,
          aria: {
            current: node.path === activePath ? "true" : "false",
            label: `${node.path}${description ? `, selected ${description}` : ""}`,
          },
          onClick: () => void selectFile(node.path),
        },
        el("span", { class: "source-tree-filemark", aria: { hidden: "true" } }, "·"),
        el("span", { class: "source-tree-name trunc" }, node.name),
        description ? el("span", { class: "badge badge-verified" }, description) : null,
      ),
    );
  }

  function paintTree(): void {
    if (!treeHost) return;
    const scroll = treeHost.scrollTop;
    if (fileLoading && !filePaths.length)
      mount(
        treeHost,
        el("div", { class: "source-browser-state", role: "status" }, "Loading repository files…"),
      );
    else if (fileError)
      mount(
        treeHost,
        el(
          "div",
          { class: "source-browser-state stack-tight", role: "status" },
          el("div", { class: "field-error" }, fileError),
          el(
            "button",
            { class: "btn btn-sm", type: "button", onClick: () => void loadFiles() },
            "Retry",
          ),
        ),
      );
    else if (!filePaths.length)
      mount(
        treeHost,
        el(
          "div",
          { class: "source-browser-state empty" },
          el("div", { class: "empty-title" }, "No files match"),
          el("div", { class: "empty-hint" }, "Try a shorter path fragment."),
        ),
      );
    else
      mount(
        treeHost,
        el(
          "ul",
          { class: "source-tree", aria: { label: "Repository files" } },
          ...buildFileTree(filePaths).map(treeNode),
        ),
        filePaths.length >= FILE_LIMIT
          ? el(
              "p",
              { class: "source-tree-limit hint" },
              `Showing the first ${FILE_LIMIT} matches. Filter to reach files outside this view.`,
            )
          : null,
      );
    treeHost.scrollTop = scroll;
  }

  async function selectFile(path: string): Promise<void> {
    activePath = path;
    for (const parent of ancestors(path)) expanded.add(parent);
    anchor = null;
    active = null;
    focusedLine = 1;
    preview = null;
    decoded = null;
    previewError = "";
    paintTree();
    paintViewer();
    const seq = ++previewSeq;
    try {
      const next = await getJson<FilePreview>(
        `/api/file?${new URLSearchParams({ path }).toString()}`,
      );
      if (seq !== previewSeq || activePath !== path) return;
      preview = next;
      decoded = decodeFilePreview(next.content);
    } catch (cause) {
      if (seq !== previewSeq || activePath !== path) return;
      previewError = say(cause);
    }
    paintViewer();
  }

  function currentDraft(): { start: number; end: number } | null {
    return anchor === null || active === null ? null : draftRange(anchor, active);
  }

  function paintDraft(): void {
    if (!draftHost || !decoded) return;
    const draft = currentDraft();
    mount(
      draftHost,
      draft
        ? el(
            "div",
            { class: "row row-tight" },
            el(
              "span",
              { class: "sr-only", role: "status", aria: { live: "polite" } },
              `Draft source region lines ${draft.start} through ${draft.end}`,
            ),
            el("span", { class: "badge badge-info" }, `draft ${draft.start}–${draft.end}`),
            el(
              "button",
              {
                class: "btn btn-sm btn-primary",
                type: "button",
                onClick: (event) =>
                  void commitDraft(false, event.currentTarget as HTMLButtonElement),
              },
              "Add region",
            ),
            el(
              "button",
              {
                class: "btn btn-sm btn-ghost",
                type: "button",
                onClick: (event) =>
                  void commitDraft(true, event.currentTarget as HTMLButtonElement),
              },
              `${draft.start}–EOF`,
            ),
            el(
              "button",
              {
                class: "btn btn-sm btn-ghost",
                type: "button",
                onClick: () => {
                  anchor = null;
                  active = null;
                  paintDraft();
                  paintHighlights();
                },
              },
              "Clear draft",
            ),
          )
        : el(
            "div",
            null,
            el(
              "span",
              { class: "sr-only", role: "status", aria: { live: "polite" } },
              "No draft source region",
            ),
            el(
              "p",
              { class: "hint" },
              "Click a line number, then Shift-click another. Use arrow keys to move; Shift+arrow extends.",
            ),
          ),
    );
  }

  function paintRegions(): void {
    if (!regionHost || !activePath) return;
    const selected = selectionsForPath(savedSelections(), activePath);
    mount(
      regionHost,
      selected.length
        ? el(
            "div",
            { class: "row row-tight" },
            ...selected.map((selection) =>
              el(
                "span",
                { class: "chip chip-source" },
                el("span", { class: "chip-kind" }, "source"),
                el(
                  "span",
                  null,
                  selection.start === undefined
                    ? "whole file"
                    : selection.end === null
                      ? `${selection.start}–EOF`
                      : selection.start === selection.end
                        ? `line ${selection.start}`
                        : `${selection.start}–${selection.end}`,
                ),
                el(
                  "button",
                  {
                    class: "chip-remove",
                    type: "button",
                    aria: { label: `Remove ${selection.label}` },
                    onClick: (event) =>
                      void removeSelection(selection, event.currentTarget as HTMLButtonElement),
                  },
                  "×",
                ),
              ),
            ),
          )
        : el("p", { class: "hint" }, "No saved source from this file."),
    );
  }

  function paintHighlights(): void {
    if (!decoded) return;
    const selected = selectionsForPath(savedSelections(), activePath);
    const draft = currentDraft();
    for (const [index, row] of lineRows.entries()) {
      const line = index + 1;
      const saved = selected.some((selection) =>
        selectionCoversLine(selection, line, decoded!.lines.length),
      );
      const drafted = Boolean(draft && line >= draft.start && line <= draft.end);
      row.classList.toggle("is-saved", saved);
      row.classList.toggle("is-draft", drafted);
      const button = lineButtons[index];
      if (button) {
        button.setAttribute("aria-pressed", String(saved || drafted));
        button.setAttribute(
          "aria-label",
          `Line ${line}${saved ? ", saved" : ""}${drafted ? ", in draft" : ""}`,
        );
      }
    }
  }

  function updateLineFocus(line: number, moveFocus: boolean): void {
    focusedLine = line;
    for (const [index, button] of lineButtons.entries())
      button.tabIndex = index + 1 === line ? 0 : -1;
    if (moveFocus) lineButtons[line - 1]?.focus();
  }

  function focusLine(line: number, extend: boolean): void {
    if (!decoded || !lineButtons.length) return;
    const next = Math.min(lineButtons.length, Math.max(1, line));
    const origin = focusedLine;
    if (extend) {
      anchor ??= active ?? origin;
      active = next;
      paintDraft();
      paintHighlights();
    }
    updateLineFocus(next, true);
  }

  function chooseLine(line: number, extend: boolean): void {
    if (extend && anchor !== null) active = line;
    else {
      anchor = line;
      active = line;
    }
    updateLineFocus(line, false);
    paintDraft();
    paintHighlights();
  }

  async function commitDraft(toEof: boolean, button: HTMLButtonElement): Promise<void> {
    const draft = currentDraft();
    if (!draft || button.disabled) return;
    button.disabled = true;
    try {
      const result = await attempt(() =>
        post("/api/context/selection", {
          mode: "range",
          path: activePath,
          start: draft.start,
          end: toEof ? null : draft.end,
        }),
      );
      if (!result) return;
      anchor = null;
      active = null;
      sync();
    } finally {
      if (button.isConnected) button.disabled = false;
    }
  }

  async function addWholeFile(button: HTMLButtonElement): Promise<void> {
    if (button.disabled) return;
    button.disabled = true;
    try {
      const result = await attempt(() =>
        post("/api/context/selection", { mode: "whole", path: activePath }),
      );
      if (result) sync();
    } finally {
      if (button.isConnected) button.disabled = false;
    }
  }

  async function removeSelection(selection: Selection, button: HTMLButtonElement): Promise<void> {
    if (button.disabled) return;
    button.disabled = true;
    try {
      const result = await attempt(() =>
        post("/api/context/remove", { value: String(selection.index) }),
      );
      if (result) sync();
    } finally {
      if (button.isConnected) button.disabled = false;
    }
  }

  function lineRow(text: string, line: number): HTMLElement {
    const textId = `source-line-text-${line}`;
    const display =
      text.length > PREVIEW_LINE_CHARACTER_LIMIT
        ? `${text.slice(0, PREVIEW_LINE_CHARACTER_LIMIT)} … [line preview truncated]`
        : text || " ";
    const button = el(
      "button",
      {
        class: "source-line-number",
        type: "button",
        aria: { label: `Line ${line}`, describedby: textId, pressed: "false" },
        tabIndex: line === focusedLine ? 0 : -1,
        onClick: (event) => chooseLine(line, event.shiftKey),
        onKeyDown: (event) => {
          if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
          event.preventDefault();
          focusLine(line + (event.key === "ArrowUp" ? -1 : 1), event.shiftKey);
        },
      },
      line,
    );
    lineButtons.push(button);
    const row = el(
      "div",
      { class: "source-line" },
      button,
      el("code", { id: textId, class: "source-line-code" }, display),
    );
    lineRows.push(row);
    return row;
  }

  function paintViewer(): void {
    if (!viewerHost) return;
    lineRows = [];
    lineButtons = [];
    if (!activePath)
      return mount(
        viewerHost,
        el(
          "div",
          { class: "source-browser-placeholder empty empty-center" },
          el("div", { class: "empty-title" }, "Choose a file"),
          el("div", { class: "empty-hint" }, "Its numbered source lines will appear here."),
        ),
      );
    if (previewError)
      return mount(
        viewerHost,
        el(
          "div",
          { class: "source-browser-placeholder stack", role: "status" },
          el("div", { class: "field-error" }, previewError),
          el(
            "button",
            { class: "btn", type: "button", onClick: () => void selectFile(activePath) },
            "Retry file",
          ),
          el(
            "button",
            {
              class: "btn btn-ghost",
              type: "button",
              onClick: (event) => void addWholeFile(event.currentTarget as HTMLButtonElement),
            },
            "Select whole file without preview",
          ),
        ),
      );
    if (!preview || !decoded)
      return mount(
        viewerHost,
        el("div", { class: "source-browser-placeholder", role: "status" }, "Loading source…"),
      );

    regionHost = el("div", { class: "source-regions" });
    draftHost = el("div", { class: "source-draft" });
    const visibleLines = decoded.lines.slice(0, PREVIEW_LINE_LIMIT);
    const code = el(
      "div",
      { class: "source-code", aria: { label: `Source lines for ${activePath}` } },
      ...visibleLines.map((text, index) => lineRow(text, index + 1)),
      visibleLines.length < decoded.lines.length
        ? el(
            "div",
            { class: "source-preview-note", role: "status" },
            `Preview limited to the first ${visibleLines.length} of ${decoded.lines.length} lines.`,
          )
        : null,
      visibleLines.length === decoded.lines.length
        ? el(
            "div",
            { class: "source-eof" },
            `EOF · final newline ${decoded.finalNewline ? "present" : "absent"}`,
          )
        : null,
    );
    mount(
      viewerHost,
      el(
        "div",
        { class: "source-viewer-head" },
        el(
          "div",
          { class: "row row-tight" },
          el("strong", { class: "path trunc grow", title: activePath }, activePath),
          el(
            "span",
            { class: "num dim" },
            `${decoded.lines.length} lines · ≈${tokens(preview.estimatedTokens)} tok`,
          ),
          el(
            "button",
            {
              class: "btn btn-sm btn-ghost",
              type: "button",
              onClick: (event) => void addWholeFile(event.currentTarget as HTMLButtonElement),
            },
            "+ whole file",
          ),
        ),
        regionHost,
        draftHost,
      ),
      code,
    );
    paintRegions();
    paintDraft();
    paintHighlights();
  }

  function sync(): void {
    if (!opened) return;
    paintTree();
    paintRegions();
    paintDraft();
    paintHighlights();
  }

  function open(): void {
    includeInitialExpansion();
    opened = true;
    openModal(
      (close) => {
        const filterInput = el("input", {
          id: "source-filter",
          class: "input input-sm input-mono",
          value: filter,
          placeholder: "Filter by path",
          spellcheck: false,
          autocomplete: "off",
        });
        let timer = 0;
        filterInput.addEventListener("input", () => {
          filter = filterInput.value.trim();
          clearTimeout(timer);
          timer = setTimeout(() => void loadFiles(), 160);
        });
        treeHost = el("div", { class: "source-tree-pane" });
        viewerHost = el("div", { class: "source-viewer-pane" });
        paintTree();
        paintViewer();
        if (!filePaths.length && !fileLoading) void loadFiles();
        return el(
          "div",
          { class: "source-browser stack" },
          el(
            "div",
            { class: "source-browser-title row row-tight" },
            el(
              "div",
              { class: "grow" },
              el("h2", { class: "h2" }, "Browse source context"),
              el(
                "p",
                { class: "hint" },
                "Saved regions are staged for the next message and authorize their file path for patches. Building consumes them.",
              ),
            ),
            el("button", { class: "btn btn-ghost", type: "button", onClick: close }, "Close"),
          ),
          el(
            "div",
            { class: "source-browser-grid" },
            el(
              "aside",
              { class: "source-browser-files", aria: { label: "Repository file browser" } },
              el("label", { class: "field-label", htmlFor: "source-filter" }, "Filter files"),
              filterInput,
              treeHost,
            ),
            viewerHost,
          ),
        );
      },
      () => {
        opened = false;
        anchor = null;
        active = null;
        treeHost = null;
        viewerHost = null;
        regionHost = null;
        draftHost = null;
        lineRows = [];
        lineButtons = [];
      },
    );
  }

  return { open, sync };
}
