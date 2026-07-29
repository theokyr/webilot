import type { SessionEvent, TurnArtifacts, TurnInventory } from "@webilot/server";
import { ApiFailure, getJson, getText } from "../api.js";
import { bytes, clock, el, mount as render, type Child } from "../dom.js";
import { events, snapshot, subscribe } from "../state.js";

/**
 * The verified event chain and an artifact browser over turns/ and inbox/. The chain is verified;
 * individual fields inside an event are not, because some of them quote what a web chat sent.
 */

interface Pane {
  label: string;
  text: string;
  /** These bytes came from the web chat. Draw them, never dress them as a local fact. */
  untrusted: boolean;
}

const NOISE = new Set(["type", "at", "sessionId", "previousHash", "hash"]);
const LIMIT = 200;
const untrustedArtifact = (name: string): boolean =>
  name.startsWith("response") || name === "patch.diff" || name === "compaction.json";

let host: HTMLElement;
let filterBox: HTMLInputElement;
let logBox: HTMLElement;
let browserBox: HTMLElement;
let viewBox: HTMLElement;

let inventory: TurnInventory | null = null;
let inventoryFor = "";
let viewing: { title: string; panes: Pane[] } | null = null;
let filter = "";
let logKey = "";
let browserKey = "";
let viewKey = "";

const say = (cause: unknown): string =>
  cause instanceof ApiFailure ? cause.message : String(cause);
const size = (text: string): string => bytes(new TextEncoder().encode(text).length);

function show(value: unknown): string {
  const rendered = typeof value === "string" ? value : JSON.stringify(value);
  const text = rendered ?? String(value);
  return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}

function row(event: SessionEvent): HTMLElement {
  const fields = Object.entries(event).filter(([name]) => !NOISE.has(name));
  return el(
    "div",
    { class: "list-item" },
    el(
      "div",
      { class: "row row-tight" },
      el("span", { class: "timeline-time" }, clock(event.at)),
      el("span", { class: "strong mono" }, event.type),
    ),
    fields.length
      ? el(
          "div",
          { class: "kv" },
          ...fields.flatMap(([name, value]) => [
            el("span", { class: "kv-key" }, name),
            el("span", { class: "kv-value break mono" }, show(value)),
          ]),
        )
      : null,
  );
}

function renderLog(): void {
  const log = events();
  const key = `${log.length}|${log[log.length - 1]?.previousHash ?? ""}|${filter}`;
  if (key === logKey) return;
  logKey = key;
  const needle = filter.toLowerCase();
  const shown = (needle ? log.filter((e) => e.type.toLowerCase().includes(needle)) : log)
    .slice(-LIMIT)
    .reverse();
  render(
    logBox,
    shown.length
      ? el("div", { class: "list" }, ...shown.map(row))
      : el(
          "div",
          { class: "empty" },
          el("div", { class: "empty-title" }, log.length ? "Nothing matches" : "No events yet"),
        ),
    el(
      "p",
      { class: "hint" },
      `Newest first · ${shown.length} of ${log.length} shown. Field values quote what was recorded, including text a web chat wrote.`,
    ),
  );
}

async function openArtifact(turnId: string, names: string[]): Promise<void> {
  const title = `${turnId} · ${names.join(" ⇄ ")}`;
  viewing = { title, panes: [] };
  viewKey = "";
  renderView();
  const panes = await Promise.all(
    names.map(async (name): Promise<Pane> => {
      try {
        return {
          label: name,
          text: await getText(`/api/session/turns/${turnId}/${name}`),
          untrusted: turnId === "inbox" || untrustedArtifact(name),
        };
      } catch (cause) {
        return { label: name, text: say(cause), untrusted: false };
      }
    }),
  );
  viewing = { title, panes };
  viewKey = "";
  renderView();
}

function paneCard(pane: Pane): Child {
  return el(
    "div",
    { class: "card grow" },
    el(
      "div",
      { class: "card-head" },
      el("span", { class: "card-title mono trunc" }, pane.label),
      el("span", { class: "spacer" }),
      el(
        "span",
        { class: `badge ${pane.untrusted ? "badge-untrusted" : "badge-verified"}` },
        pane.untrusted ? "from web chat" : "local",
      ),
      el("span", { class: "dim num" }, size(pane.text)),
    ),
    el("div", { class: "gate-list" }, el("div", { class: "pre" }, pane.text)),
  );
}

function renderView(): void {
  const key = viewing ? `${viewing.title}|${viewing.panes.length}` : "";
  if (key === viewKey) return;
  viewKey = key;
  if (!viewing) return render(viewBox);
  render(
    viewBox,
    el(
      "div",
      { class: "row row-tight" },
      el("span", { class: "label" }, viewing.title),
      el("span", { class: "spacer" }),
      el(
        "button",
        {
          class: "btn btn-sm btn-ghost",
          type: "button",
          onClick: () => {
            viewing = null;
            renderView();
          },
        },
        "Close",
      ),
    ),
    viewing.panes.length
      ? el("div", { class: "row" }, ...viewing.panes.map(paneCard))
      : el("div", { class: "skeleton" }),
  );
}

function artifactButton(turnId: string, name: string): Child {
  return el(
    "button",
    {
      class: "btn btn-sm btn-ghost",
      type: "button",
      onClick: () => void openArtifact(turnId, [name]),
    },
    name,
  );
}

function turnRow(turn: TurnArtifacts): HTMLElement {
  const both =
    turn.artifacts.includes("response.raw.txt") && turn.artifacts.includes("response.repaired.txt");
  return el(
    "div",
    { class: "list-item" },
    el(
      "div",
      { class: "row row-tight" },
      el("span", { class: "turn-id" }, turn.turnId),
      ...turn.artifacts.map((name) => artifactButton(turn.turnId, name)),
      both
        ? el(
            "button",
            {
              class: "btn btn-sm",
              type: "button",
              title: "The bytes as they arrived beside the bytes the transport repair produced",
              onClick: () =>
                void openArtifact(turn.turnId, ["response.raw.txt", "response.repaired.txt"]),
            },
            "raw ⇄ repaired",
          )
        : null,
    ),
  );
}

async function loadInventory(sessionId: string): Promise<void> {
  inventoryFor = sessionId;
  try {
    inventory = await getJson<TurnInventory>("/api/session/turns");
  } catch {
    // A session may have closed under the panel; the honest render is an empty browser.
    inventory = null;
  }
  browserKey = "";
  renderBrowser();
}

function renderBrowser(): void {
  const state = snapshot();
  const sessionId = state?.session?.id ?? "";
  if (sessionId !== inventoryFor) void loadInventory(sessionId);
  const key = `${sessionId}|${JSON.stringify(inventory)}`;
  if (key === browserKey) return;
  browserKey = key;
  const turns = inventory ? [...inventory.turns].reverse() : [];
  render(
    browserBox,
    el(
      "div",
      { class: "row row-tight" },
      el("span", { class: "label" }, "artifacts"),
      el("span", { class: "spacer" }),
      el(
        "button",
        {
          class: "btn btn-sm btn-ghost",
          type: "button",
          onClick: () => void loadInventory(sessionId),
        },
        "Refresh",
      ),
    ),
    turns.length
      ? el("div", { class: "list" }, ...turns.map(turnRow))
      : el(
          "div",
          { class: "empty" },
          el("div", { class: "empty-title" }, "No turn artifacts"),
          el("div", { class: "empty-hint" }, "Building a request writes the first one."),
        ),
    inventory?.inbox.length
      ? el(
          "div",
          { class: "stack stack-tight" },
          el("span", { class: "label" }, `inbox · ${inventory.inbox.length} raw candidates`),
          el(
            "div",
            { class: "list" },
            ...inventory.inbox
              .slice()
              .reverse()
              .map((name) =>
                el(
                  "div",
                  { class: "list-item" },
                  el(
                    "div",
                    { class: "row row-tight" },
                    artifactButton("inbox", name),
                    el("span", { class: "badge badge-untrusted" }, "from web chat"),
                  ),
                ),
              ),
          ),
          el(
            "p",
            { class: "hint" },
            "Every candidate lands here before anything is parsed, including one that bound to no turn.",
          ),
        )
      : null,
  );
}

function paint(): void {
  renderLog();
  renderBrowser();
  renderView();
}

export function mount(target: HTMLElement): void {
  host = target;
  filterBox = el("input", {
    class: "input input-sm grow",
    placeholder: "filter by event type",
    spellcheck: false,
    autocomplete: "off",
    onInput: () => {
      filter = filterBox.value;
      renderLog();
    },
  });
  logBox = el("div", { class: "stack stack-tight" });
  browserBox = el("div", { class: "stack stack-tight" });
  viewBox = el("div", { class: "stack stack-tight" });
  render(
    host,
    el(
      "div",
      { class: "row row-tight" },
      el("span", { class: "label" }, "event chain"),
      el("span", { class: "badge badge-verified" }, "hash chain verified"),
      filterBox,
    ),
    logBox,
    el("hr", { class: "divider" }),
    browserBox,
    viewBox,
  );
  subscribe(paint);
  paint();
}
