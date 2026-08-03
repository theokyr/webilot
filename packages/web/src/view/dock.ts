import type {
  BuildResult,
  ContextKind,
  CopyResult,
  MutationResult,
  ReceiveResult,
  RejectionCopyResult,
  RejectionEnvelope,
  RequestPreview,
} from "@webilot/server";
import { ApiFailure, getJson, getText, post } from "../api.js";
import {
  bytes,
  copyText,
  el,
  frag,
  mount as render,
  openModal,
  tokens,
  type Child,
} from "../dom.js";
import { clearError, setNotice, snapshot, subscribe, ui } from "../state.js";

/**
 * The manual bridge to the web chat: the only place where bytes leave this machine and the only
 * place where a candidate enters it. Everything here is one operator gesture with a disclosure
 * gate in front of it, and nothing here decides anything about the protocol.
 *
 * There are two outbound gestures — building a new turn and re-disclosing an open one — and they
 * share one gate, because docs/SPEC.md 16 requires the same gate before ANY outbound copy.
 */

interface Rejection {
  message: string;
  /** The harness's own diagnostic. Absent only when the refusal produced none. */
  envelope?: RejectionEnvelope;
}

/** Presentational only. The order mirrors the engine's own receive path, and nothing is guessed. */
const STAGES = ["frame", "json", "binding", "budget", "schema", "policy", "git"] as const;
const say = (cause: unknown): string =>
  cause instanceof ApiFailure ? cause.message : String(cause);

// Built once in mount() and never rebuilt: a repaint that replaced the paste box would drop the
// operator's focus, their caret, and the text a rejection is telling them to correct.
let controls: HTMLElement;
let feedback: HTMLElement;
let pasteBox: HTMLTextAreaElement;
let accepter: HTMLButtonElement;

let rejection: Rejection | null = null;
let controlsKey = "";
let feedbackKey = "";
let objectUrl = "";

function download(filename: string, json: string): HTMLElement {
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  return el(
    "a",
    { class: "btn btn-ghost btn-sm", href: objectUrl, download: filename },
    "Download",
  );
}

/**
 * The clipboard fallback. Chromium expires transient activation across an async round trip, so a
 * copy that had to wait for the server may simply have been refused; the operator still needs the
 * bytes, so they are always offered as selectable text and as a file.
 */
function bridge(filename: string, json: string, copied: boolean, notes: Child): HTMLElement {
  const area = el("textarea", { class: "copy-target", readOnly: true, spellcheck: false });
  area.value = json;
  return el(
    "div",
    { class: "stack" },
    copied
      ? el(
          "div",
          { class: "banner banner-ok" },
          el("span", { class: "banner-title" }, "copied"),
          el(
            "span",
            { class: "banner-body" },
            `${bytes(new TextEncoder().encode(json).length)} are on your clipboard. Paste them as your next message.`,
          ),
        )
      : el(
          "div",
          { class: "banner banner-warn" },
          el("span", { class: "banner-title" }, "clipboard refused"),
          el(
            "span",
            { class: "banner-body" },
            "The browser would not write to the clipboard. Select the text below or download it.",
          ),
        ),
    notes,
    area,
    el(
      "div",
      { class: "row row-tight" },
      el(
        "button",
        {
          class: "btn btn-sm",
          type: "button",
          onClick: () => {
            area.focus();
            area.select();
          },
        },
        "Select all",
      ),
      download(filename, json),
      el(
        "button",
        { class: "btn btn-sm btn-ghost", type: "button", onClick: () => void copyText(json) },
        "Copy again",
      ),
    ),
  );
}

/** The refusal surface every gate shares: the server's own sentence, and a way out. */
function refuse(box: HTMLElement, close: () => void, title: string, cause: unknown): void {
  render(
    box,
    el("h2", { class: "h3" }, title),
    el("div", { class: "field-error" }, say(cause)),
    el(
      "div",
      { class: "row right" },
      el("button", { class: "btn btn-ghost", type: "button", onClick: close }, "Close"),
    ),
  );
}

/** Where the bytes go, which is a property of the gesture rather than of what they contain. */
function destination(extra: Child): HTMLElement {
  return el(
    "div",
    { class: "gate-destination" },
    el("div", { class: "strong" }, "These bytes leave this machine."),
    el(
      "div",
      { class: "muted" },
      "They go to a shared clipboard every application here can read, and then into an untrusted web chat provider you do not control.",
    ),
    extra,
  );
}

/** Derived by the engine from the exact outbound bytes. Indicative, and never a clearance. */
function secrets(warnings: string[]): Child {
  return warnings.length
    ? el(
        "div",
        { class: "banner banner-danger" },
        el("span", { class: "banner-title" }, "secret scan"),
        el(
          "span",
          { class: "banner-body" },
          `${warnings.join(", ")}. The scan is indicative only; an empty result would not have been evidence of safety.`,
        ),
      )
    : null;
}

const dismiss = (close: () => void): HTMLElement =>
  el(
    "div",
    { class: "row right" },
    el("button", { class: "btn btn-primary", type: "button", onClick: close }, "Done"),
  );

function item(label: string, kind: string, count: number, omitted: boolean): HTMLElement {
  return el(
    "div",
    { class: "row row-tight" },
    el("span", { class: `chip chip-${kind}${omitted ? " chip-omitted" : ""}` }, label),
    el("span", { class: "dim num" }, `${tokens(count)} tok`),
  );
}

async function confirmBuild(box: HTMLElement, close: () => void): Promise<void> {
  clearError();
  let built: BuildResult;
  try {
    built = await post<BuildResult>("/api/request/build");
  } catch (cause) {
    refuse(box, close, "The request was not built", cause);
    return;
  }
  // First statement after the round trip, because the activation this gesture carried may be
  // moments from expiring. A refusal is not an error; bridge() hands over the bytes either way.
  const copied = await copyText(built.json);
  render(
    box,
    el(
      "div",
      { class: "gate-head" },
      el("h2", { class: "h3" }, `Turn ${built.turnId} is open`),
      el("span", { class: "pill pill-info num" }, bytes(built.bytes)),
      el("span", { class: "digest select-all" }, built.requestDigest.slice(0, 16)),
    ),
    bridge(
      `${built.turnId}_request.json`,
      built.json,
      copied,
      frag(
        secrets(built.secretWarnings),
        ...built.warnings.map((warning) => el("div", { class: "gate-warn" }, warning)),
        el(
          "p",
          { class: "hint" },
          "This turn stays open until a reply binds to it. Re-copying it later allocates nothing, but it passes this same gate again.",
        ),
      ),
    ),
    dismiss(close),
  );
}

async function fillGate(box: HTMLElement, close: () => void): Promise<void> {
  render(box, el("div", { class: "skeleton" }), el("div", { class: "skeleton" }));
  let preview: RequestPreview;
  try {
    preview = await getJson<RequestPreview>("/api/request/preview");
  } catch (cause) {
    refuse(box, close, "This request cannot be built", cause);
    return;
  }
  const armed = snapshot()?.handoffArmed ?? false;
  render(
    box,
    el(
      "div",
      { class: "gate-head" },
      el("h2", { class: "h3" }, `Disclose request ${preview.turnId}`),
      el("span", { class: "pill pill-info num" }, bytes(preview.bytes)),
      el("span", { class: "pill pill-muted num" }, `${tokens(preview.estimatedTokens)} tok`),
      armed ? el("span", { class: "badge badge-stale" }, "handoff armed") : null,
    ),
    destination(
      armed
        ? el(
            "div",
            { class: "gate-warn strong" },
            "A handoff is armed: this is a re-disclosure of prior task text, notes, and paths to a different conversation that has never seen this material.",
          )
        : null,
    ),
    secrets(preview.secretWarnings),
    el("div", { class: "label" }, `included · ${preview.included.length} items`),
    el(
      "div",
      { class: "gate-list" },
      ...preview.included.map((x) => item(x.label, x.kind, x.estimatedTokens, false)),
    ),
    preview.omitted.length
      ? frag(
          el("div", { class: "label gate-warn" }, `omitted · ${preview.omitted.length} items`),
          el(
            "div",
            { class: "gate-list" },
            ...preview.omitted.map((x) => item(x.label, x.kind, x.estimatedTokens, true)),
          ),
        )
      : null,
    el("div", { class: "label" }, `patch authorization · ${preview.allowedPaths.length} paths`),
    el(
      "div",
      { class: "gate-list" },
      preview.allowedPaths.length
        ? preview.allowedPaths.map((path) => el("div", { class: "path" }, path))
        : el("div", { class: "dim" }, "none — a reply to this request may not patch anything"),
    ),
    el(
      "div",
      { class: "row right" },
      el("button", { class: "btn btn-ghost", type: "button", onClick: close }, "Cancel"),
      el(
        "button",
        { class: "btn btn-primary", type: "button", onClick: () => void confirmBuild(box, close) },
        `Build ${preview.turnId} and copy`,
      ),
    ),
  );
}

/** Only the fields a gate reads. These are the harness's own persisted envelope bytes. */
interface PersistedRequest {
  requestDigest: string;
  constraints: { allowedPaths: string[] };
  context: Array<{ kind: ContextKind; label: string; estimatedTokens: number }>;
}

/** Records one disclosure, so it is a POST. The reply carries the bytes it recorded. */
async function confirmCopy(turnId: string, box: HTMLElement, close: () => void): Promise<void> {
  clearError();
  let copy: CopyResult;
  try {
    copy = await post<CopyResult>(`/api/request/${encodeURIComponent(turnId)}/copy`);
  } catch (cause) {
    refuse(box, close, `Request ${turnId} was not disclosed`, cause);
    return;
  }
  // First statement after the round trip, because the activation this gesture carried may be
  // moments from expiring. A refusal is not an error; bridge() hands over the bytes either way.
  const copied = await copyText(copy.json);
  render(
    box,
    el(
      "div",
      { class: "gate-head" },
      el("h2", { class: "h3" }, `Request ${copy.turnId} disclosed again`),
      el("span", { class: "pill pill-info num" }, bytes(copy.bytes)),
      el("span", { class: "digest select-all" }, copy.requestDigest.slice(0, 16)),
    ),
    bridge(
      `${copy.turnId}_request.json`,
      copy.json,
      copied,
      frag(
        secrets(copy.secretWarnings),
        // The scan runs on the bytes the harness hands over, so its verdict cannot exist before
        // they do. When it fires after a write that succeeded, the remedy left is to take the
        // clipboard back before anything has been pasted out of it.
        copied && copy.secretWarnings.length
          ? el(
              "button",
              {
                class: "btn btn-sm btn-danger",
                type: "button",
                onClick: () =>
                  void copyText("").then((ok) =>
                    setNotice(
                      ok
                        ? "The clipboard was overwritten. That shortens the window; it does not prove nothing read it."
                        : "The browser refused to overwrite the clipboard.",
                    ),
                  ),
              },
              "Clear the clipboard",
            )
          : null,
        el(
          "p",
          { class: "hint" },
          "No turn was allocated. The harness recorded one outbound disclosure of these exact bytes.",
        ),
      ),
    ),
    dismiss(close),
  );
}

/**
 * The gate for a turn that is already built. It reads the persisted envelope first — a read that
 * records nothing — so the operator sees what these bytes contain before the POST that discloses
 * them. Chromium expires transient activation across a round trip, so the confirmation has to come
 * first and the clipboard write has to be the first statement after it; the secret scan is the one
 * thing that cannot precede the bytes, and is reported the moment it exists.
 */
async function fillCopyGate(turnId: string, box: HTMLElement, close: () => void): Promise<void> {
  render(box, el("div", { class: "skeleton" }), el("div", { class: "skeleton" }));
  let shown: { digest: string; items: PersistedRequest["context"]; paths: string[]; total: number };
  try {
    const request = JSON.parse(
      await getText(`/api/session/turns/${encodeURIComponent(turnId)}/request.json`),
    ) as PersistedRequest;
    // Every field the gate states is read here, so an envelope that cannot be read whole is one
    // this gate refuses to offer rather than one it discloses with a blank where a warning goes.
    const items = [...request.context];
    shown = {
      digest: request.requestDigest.slice(0, 16),
      items,
      paths: [...request.constraints.allowedPaths],
      total: items.reduce((sum, entry) => sum + entry.estimatedTokens, 0),
    };
  } catch (cause) {
    refuse(box, close, `Request ${turnId} cannot be disclosed`, cause);
    return;
  }
  render(
    box,
    el(
      "div",
      { class: "gate-head" },
      el("h2", { class: "h3" }, `Disclose request ${turnId} again`),
      el("span", { class: "pill pill-muted num" }, `${tokens(shown.total)} tok`),
      el("span", { class: "digest select-all" }, shown.digest),
    ),
    destination(
      el(
        "div",
        { class: "gate-warn strong" },
        "This is a re-disclosure. These bytes have already left once, and the chat you paste them into now may never have seen this material.",
      ),
    ),
    el("div", { class: "label" }, `included · ${shown.items.length} items`),
    el(
      "div",
      { class: "gate-list" },
      ...shown.items.map((entry) => item(entry.label, entry.kind, entry.estimatedTokens, false)),
    ),
    el("div", { class: "label" }, `patch authorization · ${shown.paths.length} paths`),
    el(
      "div",
      { class: "gate-list" },
      shown.paths.length
        ? shown.paths.map((path) => el("div", { class: "path" }, path))
        : el("div", { class: "dim" }, "none — a reply to this request may not patch anything"),
    ),
    el(
      "p",
      { class: "hint" },
      "Re-copying allocates no turn. The harness rechecks the recorded digest and refuses bytes that do not match it.",
    ),
    el(
      "div",
      { class: "row right" },
      el("button", { class: "btn btn-ghost", type: "button", onClick: close }, "Cancel"),
      el(
        "button",
        {
          class: "btn btn-primary",
          type: "button",
          onClick: () => void confirmCopy(turnId, box, close),
        },
        `Disclose ${turnId} and copy`,
      ),
    ),
  );
}

const openGate = (fill: (box: HTMLElement, close: () => void) => Promise<void>): void =>
  openModal((close) => {
    const box = el("div", { class: "gate" });
    void fill(box, close);
    return box;
  });

/** The one gate in front of re-disclosing an open turn. The rail and the timeline both call it. */
export const copyGate = (turnId: string): void =>
  openGate((box, close) => fillCopyGate(turnId, box, close));

async function accept(): Promise<void> {
  const raw = pasteBox.value;
  if (!raw || !snapshot()?.hasSession) return;
  clearError();
  rejection = null;
  renderFeedback();
  try {
    // Byte-exact: no trim, no CRLF normalization, no re-serialization anywhere on this path.
    const result = await post<ReceiveResult>("/api/response/receive", { raw });
    pasteBox.value = "";
    ui.pasteBuffer = "";
    accepter.disabled = true;
    setNotice(
      `Turn ${result.turnId} accepted as ${result.status}${
        result.resolvedStale ? " — this answered an older turn than the newest one open" : ""
      }.`,
    );
  } catch (cause) {
    // The text stays in the box, and the turn stays open, so a correction can be pasted against
    // the same turn without rebuilding anything.
    const message = say(cause);
    const envelope = cause instanceof ApiFailure ? cause.rejection : undefined;
    rejection = { message, ...(envelope ? { envelope } : {}) };
    renderFeedback();
    // The refusal is the one moment the notice is wanted, so it goes to the clipboard with it.
    // Nothing is transmitted: pasting it back is still the operator's gesture.
    if (envelope && envelope.stage !== "harness") await handBack(true);
  }
}

/**
 * The refusal, as the harness stated it. Codes and suggestions are rendered verbatim from the
 * diagnostic; nothing here re-derives a stage, a cause, or a correction from the sentence.
 */
async function handBack(automatic = false): Promise<void> {
  const rev = snapshot()?.rev ?? 0;
  try {
    const result = await post<RejectionCopyResult>("/api/response/rejection/copy", { rev });
    // The clipboard can refuse without the document's permission or activation; the button below
    // stays, so a refusal here is reported rather than swallowed or retried.
    setNotice(
      (await copyText(result.json))
        ? `Rejection copied (${bytes(result.bytes)}). Paste it into the same chat; the turn stays open and a corrected reply binds to it.`
        : "The rejection notice could not reach the clipboard. Use “Copy rejection for the chat” below.",
    );
  } catch (cause) {
    if (!automatic) setNotice(say(cause));
  }
}

async function dismissRejection(): Promise<void> {
  const backed = rejection?.envelope !== undefined && snapshot()?.rejection !== undefined;
  rejection = null;
  renderFeedback();
  if (!backed) return;
  try {
    await post<MutationResult>("/api/response/rejection/clear", { rev: snapshot()?.rev ?? 0 });
  } catch (cause) {
    setNotice(say(cause));
  }
}

function issues(envelope: RejectionEnvelope): Child[] {
  return envelope.errors.map((error) =>
    el(
      "div",
      { class: "card-body" },
      el(
        "div",
        { class: "row row-tight" },
        el("span", { class: "badge badge-warn" }, error.code),
        el("span", { class: "banner-body" }, error.message),
      ),
      error.suggestions.length
        ? el("ul", { class: "hint" }, ...error.suggestions.map((text) => el("li", {}, text)))
        : el("p", { class: "hint dim" }, "No correction could be derived with confidence."),
    ),
  );
}

function renderFeedback(): void {
  const envelope = rejection?.envelope;
  const key = rejection ? `${envelope?.stage ?? "-"}|${rejection.message}` : "";
  if (key === feedbackKey) return;
  feedbackKey = key;
  if (!rejection) return render(feedback);
  const stage = envelope?.stage;
  render(
    feedback,
    el(
      "div",
      { class: "banner banner-danger", role: "status" },
      el("span", { class: "banner-title" }, stage ? `refused at ${stage}` : "not accepted"),
      // The engine's own sentence, verbatim. It names the boundary that refused the candidate.
      el("span", { class: "banner-body" }, rejection.message),
      el(
        "button",
        {
          class: "btn btn-sm btn-ghost",
          type: "button",
          // Dismissing a harness-backed refusal drops it there too, so it stops riding into the
          // next request. Dismissing a local failure only clears this banner.
          onClick: () => void dismissRejection(),
        },
        "Dismiss",
      ),
    ),
    stage
      ? el(
          "div",
          { class: "row row-tight" },
          ...STAGES.map((name) =>
            el("span", { class: `pill ${name === stage ? "pill-danger" : "pill-muted"}` }, name),
          ),
        )
      : null,
    envelope ? frag(...issues(envelope)) : null,
    envelope && envelope.stage !== "harness"
      ? el(
          "div",
          { class: "row right" },
          el(
            "button",
            { class: "btn btn-sm btn-primary", type: "button", onClick: () => void handBack() },
            "Copy rejection for the chat",
          ),
        )
      : null,
    envelope
      ? el(
          "p",
          { class: "hint" },
          "The notice repeats only this turn's identity and the errors above. It carries no source, grants no path, and advances no turn.",
        )
      : null,
    el(
      "p",
      { class: "hint" },
      "Your text is untouched above and the turn is still open. The raw bytes were kept in inbox/ either way.",
    ),
  );
}

function renderControls(): void {
  const state = snapshot();
  const open = state?.openTurns ?? [];
  const next = String(state?.nextTurn ?? 0).padStart(4, "0");
  const ready = Boolean(state?.hasSession && state.task.trim());
  const key = JSON.stringify([ready, next, open]);
  if (key === controlsKey) return;
  controlsKey = key;
  render(
    controls,
    el(
      "button",
      {
        class: "btn btn-primary",
        type: "button",
        disabled: !ready,
        title: open.length
          ? `Allocates turn ${next} and leaves ${open.map((t) => t.turnId).join(", ")} open.`
          : `Allocates turn ${next}.`,
        onClick: () => openGate(fillGate),
      },
      `Build ${next}`,
    ),
    open.length
      ? el(
          "span",
          { class: "dim num" },
          open.length === 1 ? "keeps 1 turn open" : `keeps ${open.length} turns open`,
        )
      : null,
    ...open.map((turn) =>
      el(
        "button",
        {
          class: "btn btn-sm",
          type: "button",
          title: `Re-disclose the persisted request for ${turn.turnId}. No turn is allocated.`,
          onClick: () => copyGate(turn.turnId),
        },
        `⧉ ${turn.turnId}${turn.destination ? ` · ${turn.destination}` : ""}`,
      ),
    ),
  );
}

async function readClipboard(): Promise<void> {
  try {
    const raw = await navigator.clipboard.readText();
    pasteBox.value = raw;
    ui.pasteBuffer = raw;
    accepter.disabled = raw === "";
    pasteBox.focus();
  } catch {
    setNotice("The browser refused to read the clipboard. Paste into the box with Ctrl/⌘+V.");
  }
}

export function mount(host: HTMLElement): void {
  controls = el("div", { class: "row row-tight" });
  feedback = el("div", { class: "stack stack-tight" });
  pasteBox = el("textarea", {
    class: "textarea dock-paste",
    placeholder: "Paste the model's raw JSON or fenced json reply — Ctrl/⌘+Enter accepts it",
    spellcheck: false,
    autocomplete: "off",
    onInput: () => {
      ui.pasteBuffer = pasteBox.value;
      accepter.disabled = pasteBox.value === "";
    },
    // Plain text at the exact bytes the operator copied, so no rich-text coercion can reach the
    // buffer that is posted: the raw artifact must be what they actually pasted.
    onPaste: (event) => {
      const raw = event.clipboardData?.getData("text/plain");
      if (raw === undefined) return;
      event.preventDefault();
      pasteBox.setRangeText(raw, pasteBox.selectionStart, pasteBox.selectionEnd, "end");
      ui.pasteBuffer = pasteBox.value;
      accepter.disabled = false;
    },
    onKeyDown: (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) void accept();
    },
  });
  accepter = el(
    "button",
    { class: "btn btn-primary", type: "button", disabled: true, onClick: () => void accept() },
    "Accept",
  );
  pasteBox.value = ui.pasteBuffer;
  accepter.disabled = pasteBox.value === "";
  render(
    host,
    el(
      "div",
      { class: "dock-row" },
      controls,
      el("div", { class: "dock-sep" }),
      pasteBox,
      el(
        "div",
        { class: "row row-tight" },
        el(
          "button",
          { class: "btn btn-sm", type: "button", onClick: () => void readClipboard() },
          "⇤ Read clipboard",
        ),
        accepter,
      ),
    ),
    feedback,
  );
  subscribe(() => {
    renderControls();
    // A refusal outlives this page: the harness holds it until its turn resolves, so a reload
    // still shows what was refused and still offers the notice.
    const stored = snapshot()?.rejection;
    if (!rejection && stored)
      rejection = { message: stored.envelope.errors[0]?.message ?? "", envelope: stored.envelope };
    // A banner backed by the harness disappears when the harness drops it, and only then. A
    // local-only failure — a stale revision, a transport error — is left alone.
    else if (rejection?.envelope && !stored) rejection = null;
    renderFeedback();
  });
  renderControls();
}
