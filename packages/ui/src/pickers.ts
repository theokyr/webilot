/**
 * In-page pickers for the platforms that have no native ones. Each resolves with the operator's
 * choice, or undefined when they cancelled; none of them changes anything itself.
 */
import { REFUSALS, type Confirm, type FileHit, type RefusalValue } from "@webilot/app/contract";
import { el, fill } from "./dom.js";
import type { Platform } from "./platform.js";

export function openModal(
  build: (close: () => void) => HTMLElement,
  onClose?: () => void,
): () => void {
  const overlay = el("div", { class: "overlay" });
  const close = (): void => {
    overlay.remove();
    document.removeEventListener("keydown", onKey, true);
    onClose?.();
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.stopPropagation();
      close();
    }
  };
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) close();
  });
  document.addEventListener("keydown", onKey, true);
  overlay.append(build(close));
  document.body.append(overlay);
  return close;
}

const buttons = (...children: HTMLElement[]): HTMLElement =>
  el("div", { class: "right" }, children);

export function confirmModal(confirm: Confirm): Promise<boolean> {
  return new Promise((resolve) => {
    let answered = false;
    openModal(
      (close) =>
        el(
          "div",
          { class: "modal" },
          el("h2", null, confirm.title),
          el("div", { class: "confirm-detail" }, confirm.detail),
          buttons(
            el("button", { class: "btn btn-ghost", type: "button", onClick: close }, "Cancel"),
            el(
              "button",
              {
                class: `btn ${confirm.danger ? "btn-danger" : "btn-primary"}`,
                type: "button",
                onClick: () => {
                  answered = true;
                  close();
                  resolve(true);
                },
              },
              confirm.action,
            ),
          ),
        ),
      () => {
        if (!answered) resolve(false);
      },
    );
  });
}

interface Choice<T> {
  value: T;
  label: string;
  detail?: string;
  current?: boolean;
}

/** One choice from a short list. */
export function chooseOne<T>(title: string, choices: Choice<T>[]): Promise<T | undefined> {
  return new Promise((resolve) => {
    let chosen = false;
    openModal(
      (close) =>
        el(
          "div",
          { class: "modal" },
          el("h2", null, title),
          el(
            "div",
            { class: "choices" },
            choices.map((choice) =>
              el(
                "button",
                {
                  class: `choice${choice.current ? " is-current" : ""}`,
                  type: "button",
                  onClick: () => {
                    chosen = true;
                    close();
                    resolve(choice.value);
                  },
                },
                el(
                  "span",
                  { class: "choice-label" },
                  `${choice.current ? "✓ " : ""}${choice.label}`,
                ),
                choice.detail ? el("span", { class: "choice-detail" }, choice.detail) : null,
              ),
            ),
          ),
          buttons(
            el("button", { class: "btn btn-ghost", type: "button", onClick: close }, "Cancel"),
          ),
        ),
      () => {
        if (!chosen) resolve(undefined);
      },
    );
  });
}

/** Any subset of a short list. */
export function chooseMany(
  title: string,
  options: string[],
  selected: string[],
): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    const picked = new Set(selected.map((name) => name.toLowerCase()));
    let saved = false;
    openModal(
      (close) =>
        el(
          "div",
          { class: "modal" },
          el("h2", null, title),
          options.length
            ? el(
                "div",
                { class: "choices" },
                options.map((name) => {
                  const box = el("input");
                  box.type = "checkbox";
                  box.checked = picked.has(name.toLowerCase());
                  box.addEventListener("change", () =>
                    box.checked
                      ? picked.add(name.toLowerCase())
                      : picked.delete(name.toLowerCase()),
                  );
                  return el("label", { class: "choice choice-check" }, box, el("span", null, name));
                }),
              )
            : el(
                "span",
                { class: "hint" },
                "This repository declares no skills under .github/skills/<name>/SKILL.md.",
              ),
          buttons(
            el("button", { class: "btn btn-ghost", type: "button", onClick: close }, "Cancel"),
            el(
              "button",
              {
                class: "btn btn-primary",
                type: "button",
                onClick: () => {
                  saved = true;
                  close();
                  resolve(options.filter((name) => picked.has(name.toLowerCase())));
                },
              },
              "Save",
            ),
          ),
        ),
      () => {
        if (!saved) resolve(undefined);
      },
    );
  });
}

export const chooseRefusal = (): Promise<RefusalValue | undefined> =>
  chooseOne(
    "Why is this refused? The reason is carried so the model stops asking.",
    REFUSALS.map((entry) => ({ value: entry.value, label: entry.value, detail: entry.detail })),
  );

/** A path, with its matched characters marked. Built from text nodes only. */
function highlighted(path: string, positions: number[]): HTMLElement {
  const node = el("span", { class: "path trunc" });
  const marks = new Set(positions);
  let run = "";
  let marked = false;
  const flush = (): void => {
    if (!run) return;
    node.append(marked ? el("b", null, run) : document.createTextNode(run));
    run = "";
  };
  for (let i = 0; i < path.length; i++) {
    const now = marks.has(i);
    if (now !== marked) {
      flush();
      marked = now;
    }
    run += path[i];
  }
  flush();
  return node;
}

const ROW = 26;
const PAGE = 500;

/**
 * Repository files, searched on the host and drawn as a virtual list: only the rows in view
 * exist in the DOM, so a hundred thousand files cost what thirty do. Typing is debounced and the
 * answer to a superseded search is ignored. With no query it browses one directory at a time.
 */
export function pickFiles(platform: Platform, attached: string[]): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    const picked = new Set<string>();
    const held = new Set(attached);
    let hits: FileHit[] = [];
    let total = 0;
    let dir = "";
    let dirs: string[] = [];
    let query = "";
    let seq = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    const input = el("input", { class: "mono", placeholder: "Search files — fuzzy, e.g. srvapi" });
    input.type = "search";
    const status = el("span", { class: "hint" });
    const crumbs = el("div", { class: "crumbs" });
    const viewport = el("div", { class: "vlist" });
    const spacer = el("div", { class: "vlist-spacer" });
    const rows = el("div", { class: "vlist-rows" });
    viewport.append(spacer, rows);
    const attachButton = el("button", { class: "btn btn-primary", type: "button" }, "Attach");

    const paint = (): void => {
      const entries: Array<{ kind: "dir" | "file"; path: string; positions: number[] }> = [
        ...(query ? [] : dirs.map((path) => ({ kind: "dir" as const, path, positions: [] }))),
        ...hits.map((hit) => ({ kind: "file" as const, ...hit })),
      ];
      spacer.style.setProperty("height", `${entries.length * ROW}px`);
      const first = Math.max(0, Math.floor(viewport.scrollTop / ROW) - 5);
      const count = Math.ceil(viewport.clientHeight / ROW) + 10;
      rows.style.setProperty("transform", `translateY(${first * ROW}px)`);
      fill(
        rows,
        entries.slice(first, first + count).map((entry) => {
          if (entry.kind === "dir")
            return el(
              "button",
              {
                class: "vrow vrow-dir",
                type: "button",
                onClick: () => {
                  dir = entry.path;
                  void load();
                },
              },
              el("span", { class: "path trunc" }, `${entry.path.slice(dir ? dir.length + 1 : 0)}/`),
            );
          const box = el("input");
          box.type = "checkbox";
          box.checked = picked.has(entry.path) || held.has(entry.path);
          box.disabled = held.has(entry.path);
          box.addEventListener("change", () => {
            if (box.checked) picked.add(entry.path);
            else picked.delete(entry.path);
            attachButton.textContent = picked.size ? `Attach ${picked.size}` : "Attach";
          });
          return el(
            "label",
            { class: "vrow", title: entry.path },
            box,
            highlighted(
              query || !dir ? entry.path : entry.path.slice(dir.length + 1),
              query ? entry.positions : [],
            ),
          );
        }),
      );
    };
    viewport.addEventListener("scroll", paint, { passive: true });

    const paintCrumbs = (): void => {
      const parts = dir ? dir.split("/") : [];
      fill(
        crumbs,
        query
          ? null
          : [
              el(
                "button",
                { class: "crumb", type: "button", onClick: () => ((dir = ""), void load()) },
                "repository",
              ),
              parts.map((part, index) => [
                el("span", { class: "muted" }, " / "),
                el(
                  "button",
                  {
                    class: "crumb",
                    type: "button",
                    onClick: () => ((dir = parts.slice(0, index + 1).join("/")), void load()),
                  },
                  part,
                ),
              ]),
            ],
      );
    };

    const load = async (): Promise<void> => {
      const mine = ++seq;
      status.textContent = "Searching…";
      try {
        if (query) {
          const found = await platform.query({ type: "files", query, limit: PAGE });
          if (mine !== seq) return;
          hits = found.items;
          total = found.total;
          dirs = [];
          status.textContent = found.truncated
            ? `Best ${found.items.length} of ${total} matches — type more to narrow`
            : `${total} match${total === 1 ? "" : "es"}`;
        } else {
          const tree = await platform.query({ type: "tree", dir });
          if (mine !== seq) return;
          dirs = tree.dirs;
          hits = tree.files.map((path) => ({ path, positions: [] }));
          total = hits.length;
          status.textContent = `${dirs.length} folder(s), ${hits.length} file(s)`;
        }
      } catch (cause) {
        if (mine === seq) status.textContent = `Search failed: ${(cause as Error).message}`;
        return;
      }
      viewport.scrollTop = 0;
      paintCrumbs();
      paint();
    };

    input.addEventListener("input", () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        query = input.value.trim();
        void load();
      }, 120);
    });
    input.addEventListener("keydown", (event) => {
      // Enter picks the best match, so search-then-Enter attaches one file without the mouse.
      if (event.key !== "Enter") return;
      event.preventDefault();
      const best = hits[0]?.path;
      if (best && !held.has(best)) picked.add(best);
      attachButton.click();
    });

    openModal(
      (close) => {
        attachButton.addEventListener("click", () => {
          done = true;
          close();
          resolve([...picked]);
        });
        return el(
          "div",
          { class: "modal modal-wide" },
          el("h2", null, "Attach files"),
          input,
          crumbs,
          viewport,
          el(
            "div",
            { class: "right" },
            status,
            el("span", { class: "spacer" }),
            el("button", { class: "btn btn-ghost", type: "button", onClick: close }, "Cancel"),
            attachButton,
          ),
        );
      },
      () => {
        if (timer) clearTimeout(timer);
        seq++;
        if (!done) resolve(undefined);
      },
    );
    input.focus();
    void load();
  });
}
