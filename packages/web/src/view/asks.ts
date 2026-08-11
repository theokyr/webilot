import type {
  AskEntry,
  CommandResult,
  ContextAsk,
  FilePreview,
  GrantAllResult,
  Refusal,
  ResponseAction,
  SearchHit,
} from "@webilot/server";
import { ApiFailure, attempt, getJson, getText, post } from "../api.js";
import {
  copyText,
  el,
  frag,
  mount as render,
  openModal,
  tokens,
  untrusted,
  type Child,
} from "../dom.js";
import { health, setNotice, snapshot, subscribe } from "../state.js";
import { filePreviewLineCount } from "./source-browser-model.js";

/**
 * The ask ledger. Every card separates three things that must never be confused: what the web
 * chat asked for and why (untrusted), what the harness worked out that ask actually names
 * (verified locally), and what the operator may do about it.
 */

type Payload =
  | { of: "context"; ask: ContextAsk }
  | { of: "command"; argv: string[]; purpose: string; expect: string };
type Resolution = { label: string; lines: number; tokens: number } | { error: string };

const REFUSALS: readonly Refusal[] = [
  "declined",
  "not_found",
  "unsafe_path",
  "too_large",
  "budget",
  "duplicate",
  "not_allowlisted",
];
const PILL: Record<AskEntry["status"], string> = {
  pending: "pill-info",
  granted: "pill-ok",
  refused: "pill-danger",
  answered: "pill-stale",
};
const ORDER: readonly AskEntry["status"][] = ["pending", "granted", "answered", "refused"];

const payloads = new Map<string, Payload>();
const resolutions = new Map<string, Resolution>();
const found = new Map<string, SearchHit[] | { error: string }>();
const specs = new Map<string, string>();
const wanted = new Set<string>();

let host: HTMLElement;
let version = 0;
let key = "";

const say = (cause: unknown): string =>
  cause instanceof ApiFailure ? cause.message : String(cause);
const route = (id: string, leaf: string): string => `/api/asks/${encodeURIComponent(id)}/${leaf}`;

function bump(): void {
  version++;
  paint();
}

/** Mirrors the harness's own `<turnId>.<actionIndex>.<askIndex>`; nothing here parses an id. */
function indexTurn(turnId: string, actions: readonly ResponseAction[]): void {
  actions.forEach((action, index) => {
    if (action.type === "request_context")
      action.requests.forEach((ask, at) =>
        payloads.set(`${turnId}.${index}.${at}`, { of: "context", ask }),
      );
    else if (action.type === "request_command")
      payloads.set(`${turnId}.${index}.0`, {
        of: "command",
        argv: action.argv,
        purpose: action.purpose,
        expect: action.expect,
      });
  });
}

async function loadTurn(turnId: string): Promise<void> {
  try {
    const parsed = JSON.parse(await getText(`/api/session/turns/${turnId}/response.json`)) as {
      actions?: ResponseAction[];
    };
    indexTurn(turnId, parsed.actions ?? []);
  } catch {
    // An older turn's artifact may be unreadable. The ledger row still renders; only the payload
    // -dependent affordances stay hidden, which is the honest outcome.
  }
  bump();
}

async function preview(id: string, params: URLSearchParams): Promise<void> {
  try {
    const file = await getJson<FilePreview>(`/api/file?${params.toString()}`);
    resolutions.set(id, {
      label: file.label,
      lines: filePreviewLineCount(file.content),
      tokens: file.estimatedTokens,
    });
  } catch (cause) {
    resolutions.set(id, { error: say(cause) });
  }
  bump();
}

/** Asked of the harness from the ask's own typed fields; no display string is ever re-parsed. */
async function resolve(id: string, ask: ContextAsk): Promise<void> {
  if (!("ask" in ask)) return preview(id, new URLSearchParams({ path: ask.path }));
  if (ask.ask !== "file") return;
  const params = new URLSearchParams({ path: ask.path });
  if (ask.start !== undefined) {
    params.set("start", String(ask.start));
    // An absent end is the single line; a null end is open-ended to EOF.
    if (ask.end === null) params.set("end", "");
    else if (ask.end !== undefined) params.set("end", String(ask.end));
  }
  return preview(id, params);
}

function sync(): void {
  const state = snapshot();
  if (!state) return;
  if (state.response) indexTurn(state.response.turnId, state.response.actions);
  for (const entry of state.asks) {
    if (!payloads.has(entry.id) && !wanted.has(entry.turnId)) {
      wanted.add(entry.turnId);
      void loadTurn(entry.turnId);
    }
    const payload = payloads.get(entry.id);
    if (payload?.of === "context" && !resolutions.has(entry.id) && !wanted.has(entry.id)) {
      wanted.add(entry.id);
      void resolve(entry.id, payload.ask);
    }
  }
}

const kv = (name: string, value: string): Child[] => [
  el("span", { class: "kv-key" }, name),
  el("span", { class: "kv-value break" }, value),
];

/** One element per row. A re-joined shell string is the artifact that lies about what would run. */
function argvBlock(argv: readonly string[]): HTMLElement {
  return el(
    "div",
    { class: "argv" },
    ...argv.map((value, index) =>
      el(
        "div",
        { class: "argv-item" },
        el("span", { class: "argv-index" }, String(index)),
        el("span", { class: "argv-value" }, value),
      ),
    ),
  );
}

function localZone(entry: AskEntry, payload: Payload | undefined): Child {
  const head = el(
    "div",
    { class: "trust-head" },
    el("span", { class: "badge badge-verified" }, "verified locally"),
  );
  if (entry.kind === "command")
    return frag(
      head,
      el(
        "div",
        { class: "verified" },
        el(
          "div",
          { class: "kv" },
          ...kv("program", payload?.of === "command" ? (payload.argv[0] ?? "—") : "—"),
          ...kv("expects", payload?.of === "command" ? payload.expect : "—"),
          ...kv(
            "allowlist",
            entry.refusal === "not_allowlisted"
              ? "refused: this program may not even be offered"
              : "offerable — the allowlist decides what may be offered, never what runs",
          ),
          ...kv("execution", "a distinct operator action, approved once, never persisted"),
        ),
      ),
    );
  if (entry.kind === "search")
    return frag(
      head,
      el(
        "div",
        { class: "verified" },
        el("div", null, entry.display),
        el("div", null, "fixed-string search, never a regular expression; returns coordinates"),
      ),
    );
  const resolution = resolutions.get(entry.id);
  return frag(
    head,
    el(
      "div",
      { class: "verified" },
      el("div", null, entry.display),
      !resolution
        ? el("div", { class: "skeleton" })
        : "error" in resolution
          ? el("div", { class: "field-error" }, resolution.error)
          : el(
              "div",
              null,
              `${resolution.label} · ${resolution.lines} lines · ~${tokens(resolution.tokens)} tokens`,
            ),
    ),
  );
}

function hitList(entry: AskEntry): Child {
  const result = found.get(entry.id);
  if (!result) return null;
  if ("error" in result) return el("div", { class: "field-error" }, result.error);
  if (!result.length) return el("div", { class: "hint" }, "No hits.");
  return el(
    "div",
    { class: "gate-list" },
    ...result.map((hit) =>
      el(
        "button",
        {
          class: "list-item-title",
          type: "button",
          title: "Use this coordinate as the narrowed selection",
          onClick: () => {
            specs.set(entry.id, `${hit.path}:${hit.line}`);
            bump();
          },
        },
        el("span", { class: "path" }, `${hit.path}:${hit.line}`),
        el("span", { class: "dim break" }, ` ${hit.excerpt}`),
      ),
    ),
  );
}

function outputModal(id: string): void {
  openModal((close) => {
    const out = el("textarea", { class: "textarea", spellcheck: false, placeholder: "stdout" });
    const err = el("textarea", { class: "textarea", spellcheck: false, placeholder: "stderr" });
    const code = el("input", { class: "input input-sm", type: "number", value: "0" });
    return el(
      "div",
      { class: "stack" },
      el("h2", { class: "h3" }, "Attach command output"),
      el(
        "p",
        { class: "hint" },
        "Run the command yourself and paste what it printed. The output is stored as evidence and is not fed back to the model until you build the next request.",
      ),
      el("div", { class: "field" }, el("span", { class: "field-label" }, "stdout"), out),
      el("div", { class: "field" }, el("span", { class: "field-label" }, "stderr"), err),
      el("div", { class: "field" }, el("span", { class: "field-label" }, "exit code"), code),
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
              void attempt(() =>
                post(route(id, "output"), {
                  stdout: out.value,
                  stderr: err.value,
                  exitCode: Math.trunc(Number(code.value) || 0),
                }),
              );
            },
          },
          "Attach",
        ),
      ),
    );
  });
}

function pane(label: string, body: string): Child {
  return el(
    "div",
    { class: "card grow" },
    el("div", { class: "card-head" }, el("span", { class: "card-title mono" }, label)),
    el("div", { class: "gate-list" }, el("div", { class: "pre" }, body || "(empty)")),
  );
}

async function run(id: string, argv: string[]): Promise<void> {
  const result = await attempt(() => post<CommandResult>(route(id, "run"), { argv }));
  if (!result) return;
  openModal((close) =>
    el(
      "div",
      { class: "stack" },
      el(
        "h2",
        { class: "h3" },
        `Exit ${result.code} · ${result.durationMs} ms${result.truncated ? " · truncated at capture" : ""}`,
      ),
      el(
        "div",
        { class: "banner banner-warn" },
        el("span", { class: "banner-title" }, "patch review"),
        el(
          "span",
          { class: "banner-body" },
          "Any pending patch review was invalidated: a command may have written files, so the apply gate must be re-established with a fresh check.",
        ),
      ),
      el("div", { class: "row" }, pane("stdout", result.stdout), pane("stderr", result.stderr)),
      el(
        "div",
        { class: "row right" },
        el("button", { class: "btn btn-primary", type: "button", onClick: close }, "Close"),
      ),
    ),
  );
}

function runModal(id: string, argv: string[]): void {
  openModal((close) =>
    el(
      "div",
      { class: "stack" },
      el("h2", { class: "h3" }, "Run this command locally"),
      el(
        "div",
        { class: "banner banner-danger" },
        el("span", { class: "banner-title" }, "no sandbox"),
        el(
          "span",
          { class: "banner-body" },
          "Webilot provides no container, no seccomp profile, and no network isolation. This runs with your own privileges, in your repository, and can read all of it.",
        ),
      ),
      argvBlock(argv),
      el(
        "div",
        { class: "kv" },
        ...kv("program", argv[0] ?? ""),
        ...kv("resolved from", "the server's pinned PATH — never from the repository"),
        ...kv("environment", "constructed, not inherited: PATH, HOME, LANG and TZ only"),
        ...kv("working directory", health()?.repoRoot ?? "the inspected repository root"),
        ...kv("limits", "64 KiB per stream · 120 s wall time · stdin closed"),
      ),
      el(
        "p",
        { class: "hint" },
        "This approval is spent on this one invocation. It is never stored and a byte-identical repeat asks again.",
      ),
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
              void run(id, argv);
            },
          },
          "Run once",
        ),
      ),
    ),
  );
}

function denyRow(entry: AskEntry): Child {
  const choice = el(
    "select",
    { class: "select input-sm grow" },
    ...REFUSALS.map((refusal) => el("option", { value: refusal }, refusal)),
  );
  return el(
    "div",
    { class: "row row-tight" },
    choice,
    el(
      "button",
      {
        class: "btn btn-sm btn-danger",
        type: "button",
        title: "The refusal is carried forward so the model stops asking for this",
        onClick: () => void attempt(() => post(route(entry.id, "deny"), { refusal: choice.value })),
      },
      "Deny",
    ),
  );
}

function narrowRow(entry: AskEntry): Child {
  const input = el("input", {
    class: "input input-sm input-mono grow",
    placeholder: "path:start-end",
    spellcheck: false,
    autocomplete: "off",
    value: specs.get(entry.id) ?? (entry.kind === "file" ? entry.display : ""),
    // Deliberately not repainting: the operator is typing, and this is their text until they act.
    onInput: (event) => {
      specs.set(entry.id, (event.target as HTMLInputElement).value);
    },
  });
  return el(
    "div",
    { class: "row row-tight" },
    input,
    el(
      "button",
      {
        class: "btn btn-sm",
        type: "button",
        title: "Grant a narrower range than the one asked for",
        onClick: () =>
          void attempt(() => post(route(entry.id, "grant"), { spec: input.value.trim() })),
      },
      "Approve narrowed",
    ),
  );
}

function actions(entry: AskEntry, payload: Payload | undefined, commands: boolean): Child {
  const argv = payload?.of === "command" ? payload.argv : undefined;
  if (entry.kind === "command")
    return frag(
      el(
        "div",
        { class: "ask-actions" },
        argv
          ? el(
              "button",
              {
                class: "btn btn-sm",
                type: "button",
                title:
                  "Copied as a JSON array; an argument vector is never re-joined into a shell string",
                onClick: () => {
                  void copyText(JSON.stringify(argv));
                  setNotice("Argument vector copied as a JSON array.");
                },
              },
              "⧉ Copy argv",
            )
          : null,
        entry.status === "refused"
          ? null
          : el(
              "button",
              { class: "btn btn-sm", type: "button", onClick: () => outputModal(entry.id) },
              "⇤ Paste output",
            ),
        argv && commands && entry.status !== "refused"
          ? el(
              "button",
              {
                class: "btn btn-sm btn-danger",
                type: "button",
                onClick: () => runModal(entry.id, argv),
              },
              "▶ Run",
            )
          : null,
      ),
      entry.status === "pending" ? denyRow(entry) : null,
    );
  if (entry.status !== "pending") return null;
  return frag(
    el(
      "div",
      { class: "ask-actions" },
      entry.kind === "file"
        ? el(
            "button",
            {
              class: "btn btn-sm btn-primary",
              type: "button",
              title: "Add it as source context exactly as asked",
              onClick: () => void attempt(() => post(route(entry.id, "grant"))),
            },
            "Approve",
          )
        : el(
            "button",
            {
              class: "btn btn-sm",
              type: "button",
              onClick: () => {
                void (async () => {
                  try {
                    found.set(entry.id, await getJson<SearchHit[]>(route(entry.id, "search")));
                  } catch (cause) {
                    found.set(entry.id, { error: say(cause) });
                  }
                  bump();
                })();
              },
            },
            "Search locally",
          ),
    ),
    hitList(entry),
    narrowRow(entry),
    denyRow(entry),
  );
}

function card(entry: AskEntry, commands: boolean): HTMLElement {
  const payload = payloads.get(entry.id);
  return el(
    "div",
    { class: `ask is-${entry.status}` },
    el(
      "div",
      { class: "ask-head" },
      el("span", { class: "ask-kind" }, entry.kind),
      el("span", { class: "turn-id" }, entry.turnId),
      el("span", { class: `pill ${PILL[entry.status]}` }, entry.status),
      entry.refusal ? el("span", { class: "refusal" }, entry.refusal) : null,
    ),
    el(
      "div",
      { class: "trust-head" },
      el("span", { class: "badge badge-untrusted" }, "untrusted · from web chat"),
    ),
    untrusted(entry.reason),
    payload?.of === "command" ? argvBlock(payload.argv) : null,
    localZone(entry, payload),
    actions(entry, payload, commands),
  );
}

function paint(): void {
  sync();
  const state = snapshot();
  const asks = state?.asks ?? [];
  const commands = health()?.commandsEnabled ?? false;
  const next = JSON.stringify([asks, version, commands, state?.hasSession ?? false]);
  if (next === key) return;
  key = next;
  if (!asks.length) {
    render(
      host,
      el(
        "div",
        { class: "empty" },
        el("div", { class: "empty-title" }, "No asks yet"),
        el(
          "div",
          { class: "empty-hint" },
          "A model that needs a file, a search, or a command's output records the ask here when its reply is accepted.",
        ),
      ),
    );
    return;
  }
  render(
    host,
    ...ORDER.flatMap((status) => {
      const group = asks.filter((entry) => entry.status === status);
      if (!group.length) return [];
      const grantable = status === "pending" ? group.filter((e) => e.kind === "file") : [];
      return [
        el(
          "div",
          { class: "row" },
          el("div", { class: "label grow" }, `${status} · ${group.length}`),
          // One gesture for the common case: every pending file ask is granted exactly as
          // resolved locally. Search and command asks keep their own explicit flows.
          grantable.length >= 2
            ? el(
                "button",
                {
                  class: "btn btn-sm btn-primary",
                  type: "button",
                  title: "Grant every pending file ask exactly as locally resolved",
                  onClick: () => {
                    void (async () => {
                      const result = await attempt(() =>
                        post<GrantAllResult>("/api/asks/grant-all"),
                      );
                      if (!result) return;
                      setNotice(
                        `Approved ${result.granted.length} file ask(s)${
                          result.failed.length
                            ? `; ${result.failed.length} failed: ${result.failed
                                .map((f) => f.display)
                                .join(", ")}`
                            : ""
                        }`,
                      );
                    })();
                  },
                },
                `Approve all ${grantable.length} files`,
              )
            : null,
        ),
        ...group.map((entry) => card(entry, commands)),
      ];
    }),
    el(
      "p",
      { class: "hint" },
      "Refusals are carried forward for the life of the session so the model stops re-asking. A grant expires with the turn that supplied it.",
    ),
  );
}

export function mount(target: HTMLElement): void {
  host = target;
  subscribe(paint);
  paint();
}
