/**
 * The handoff tab: carrying one Webilot session into a brand-new web chat.
 *
 * A handoff is a locally generated evidence item — derived from the verified event log and the
 * persisted turn artifacts, quoting model prose only with an attribution — and it is the one thing
 * here that leaves for a conversation which has never seen any of this material. So the exact bytes
 * are shown before they can be sent, and the re-disclosure is stated on the panel rather than in a
 * tooltip. Compaction is offered beside it because it is what keeps a handoff small.
 */

import type { CompactResult, CompactionRef, HandoffPreview, ResponseAction } from "@webilot/server";
import { ApiFailure, attempt, getJson, getText, post } from "../api.js";
import { copyText, el, mount as render, openModal, tokens, untrusted, type Child } from "../dom.js";
import { clearError, setError, snapshot, subscribe } from "../state.js";

interface Recorded {
  coveredTurns: string[];
  digest: string;
}

/** What the generator's four levels actually render, so a level number means something. */
const LEVELS: Record<1 | 2 | 3 | 4, string> = {
  1: "per-turn detail, quoted compaction",
  2: "per-turn one-liners",
  3: "task, patched paths, selections, skills",
  4: "a single line",
};

const details = new Map<string, Recorded | { error: string }>();
const wanted = new Set<string>();

let host: HTMLElement;
let preview: HandoffPreview | null = null;
let previewError = "";
let previewKey = "";
let loading = false;
let version = 0;
let painted = "";

const say = (cause: unknown): string =>
  cause instanceof ApiFailure ? cause.message : String(cause);

function bump(): void {
  version++;
  paint();
}

async function loadPreview(): Promise<void> {
  loading = true;
  bump();
  try {
    preview = await getJson<HandoffPreview>("/api/handoff/preview");
    previewError = "";
  } catch (cause) {
    preview = null;
    previewError = say(cause);
  } finally {
    loading = false;
    bump();
  }
}

/** The claimed range lives in the persisted reply, not in the snapshot's compaction record. */
async function loadCompaction(turnId: string): Promise<void> {
  try {
    const parsed = JSON.parse(await getText(`/api/session/turns/${turnId}/response.json`)) as {
      actions?: ResponseAction[];
    };
    const action = (parsed.actions ?? []).flatMap((a) => (a.type === "compaction" ? [a] : []))[0];
    details.set(
      turnId,
      action
        ? { coveredTurns: action.coveredTurns, digest: action.digest }
        : { error: "The persisted reply for this turn carries no compaction action." },
    );
  } catch (cause) {
    details.set(turnId, { error: say(cause) });
  }
  bump();
}

function sync(): void {
  const state = snapshot();
  if (!state?.hasSession) return;
  for (const record of state.compactions)
    if (!details.has(record.sourceTurnId) && !wanted.has(record.sourceTurnId)) {
      wanted.add(record.sourceTurnId);
      void loadCompaction(record.sourceTurnId);
    }
  // A build, an arming, or a new compaction all change what the generator would emit.
  const key = `${state.session?.id ?? ""}|${state.nextTurn}|${state.handoffArmed}|${state.compactions.length}`;
  if (preview && !loading && key !== previewKey) void loadPreview();
  previewKey = key;
}

function bridge(title: string, json: string, copied: boolean): void {
  openModal((close) =>
    el(
      "div",
      { class: "stack" },
      el("h2", { class: "h3" }, title),
      el(
        "div",
        { class: `banner ${copied ? "banner-ok" : "banner-warn"}` },
        el("span", { class: "banner-title" }, copied ? "copied" : "clipboard refused"),
        el(
          "span",
          { class: "banner-body" },
          copied
            ? "The compaction request is on your clipboard. Paste it into the chat as your next message; its reply comes back through the composer like any other."
            : "The browser would not write to the clipboard. Select the text below and copy it by hand.",
        ),
      ),
      el("textarea", {
        class: "copy-target",
        rows: 12,
        readOnly: true,
        value: json,
        onFocus: (event) => (event.target as HTMLTextAreaElement).select(),
      }),
      el(
        "div",
        { class: "row right" },
        el("button", { class: "btn btn-primary", type: "button", onClick: close }, "Done"),
      ),
    ),
  );
}

async function compact(close: () => void): Promise<void> {
  close();
  clearError();
  let built: CompactResult;
  try {
    built = await post<CompactResult>("/api/compact");
  } catch (cause) {
    setError(cause);
    return;
  }
  // First statement after the round trip: transient activation expires across an await.
  const copied = await copyText(built.json);
  bridge(`Compaction turn ${built.turnId}`, built.json, copied);
}

function compactGate(nextTurn: string): void {
  openModal((close) =>
    el(
      "div",
      { class: "stack" },
      el("h2", { class: "h3" }, `Build compaction turn ${nextTurn}`),
      el(
        "p",
        { class: "hint" },
        "An ordinary message: you paste it into the chat and the reply comes back through the composer. Its request authorizes no path, so a reply to it may not patch anything.",
      ),
      el(
        "div",
        { class: "gate-destination" },
        el("div", { class: "strong" }, "These bytes leave this machine."),
        el(
          "div",
          { class: "muted" },
          "They pass through a shared clipboard and into the untrusted web chat, like every other request.",
        ),
      ),
      el(
        "p",
        { class: "hint" },
        "The answer style stays on compact afterwards. Set it back from the composer’s ＋ menu before you send ordinary work again.",
      ),
      el(
        "div",
        { class: "row right" },
        el("button", { class: "btn btn-ghost", type: "button", onClick: close }, "Cancel"),
        el(
          "button",
          { class: "btn btn-primary", type: "button", onClick: () => void compact(close) },
          "Build and copy",
        ),
      ),
    ),
  );
}

function previewBlock(): Child {
  if (loading) return el("div", { class: "skeleton" });
  if (previewError) return el("div", { class: "field-error" }, previewError);
  if (!preview) return null;
  return el(
    "div",
    { class: "stack stack-tight" },
    el(
      "div",
      { class: "row row-tight" },
      el("span", { class: "pill pill-muted num" }, `${tokens(preview.estimatedTokens)} tok`),
      el(
        "span",
        { class: "pill pill-info" },
        `detail ${preview.detailLevel} · ${LEVELS[preview.detailLevel]}`,
      ),
      el("span", { class: "spacer" }),
      el(
        "button",
        { class: "btn btn-sm btn-ghost", type: "button", onClick: () => void loadPreview() },
        "Refresh",
      ),
    ),
    el(
      "div",
      { class: "trust-head" },
      el("span", { class: "badge badge-verified" }, "generated locally"),
      el("span", { class: "badge badge-untrusted" }, "quotes model prose"),
    ),
    el("div", { class: "gate-list" }, el("div", { class: "pre" }, preview.content)),
    el(
      "p",
      { class: "hint" },
      "The exact Markdown a build would pack, byte for byte. Over budget the generator drops to a coarser level and re-renders it whole; it never emits a cut item, which is why the level can move without the text ending mid-sentence.",
    ),
  );
}

function compactionRow(record: CompactionRef): HTMLElement {
  const detail = details.get(record.sourceTurnId);
  return el(
    "div",
    { class: "list-item" },
    el(
      "div",
      { class: "row row-tight" },
      el("span", { class: "turn-id" }, record.sourceTurnId),
      el("span", { class: "pill pill-muted num" }, `through ${record.throughTurnId}`),
      el("span", { class: "spacer" }),
      el(
        "span",
        { class: "digest select-all", title: `sha256 ${record.sha256}` },
        record.sha256.slice(0, 16),
      ),
    ),
    !detail
      ? el("div", { class: "skeleton" })
      : "error" in detail
        ? el("div", { class: "field-error" }, detail.error)
        : el(
            "div",
            { class: "stack stack-tight" },
            el(
              "div",
              { class: "trust-head" },
              el("span", { class: "badge badge-verified" }, "range validated at receipt"),
            ),
            el(
              "div",
              { class: "verified break" },
              `covers ${detail.coveredTurns.length === 1 ? "1 turn" : `${detail.coveredTurns.length} turns`}: ${detail.coveredTurns.join(", ")}`,
            ),
            el(
              "div",
              { class: "trust-head" },
              el("span", { class: "badge badge-untrusted" }, "digest · from web chat"),
            ),
            el(
              "div",
              { class: "scroll", style: { "max-height": "150px" } },
              untrusted(detail.digest),
            ),
          ),
  );
}

function content(): Child[] {
  const state = snapshot();
  if (!state?.hasSession)
    return [
      el(
        "div",
        { class: "empty" },
        el("div", { class: "empty-title" }, "No session is open"),
        el("div", { class: "empty-hint" }, "Pick one on the left, or start a new chat."),
      ),
    ];
  const armed = state.handoffArmed;
  const nextTurn = String(state.nextTurn).padStart(4, "0");
  return [
    el(
      "section",
      { class: "stack stack-tight" },
      el("h3", { class: "h3" }, "Continue this session in a new chat"),
      el(
        "p",
        { class: "hint" },
        "Compact (optional) → Arm → Build → Copy → paste as the first message of the new chat.",
      ),
      el(
        "div",
        { class: "gate-destination" },
        el(
          "div",
          { class: "strong" },
          "A handoff re-discloses this session to a conversation that has never seen it.",
        ),
        el(
          "div",
          { class: "muted" },
          "Prior task text, model summaries, compaction prose, the context you selected and the paths that were patched all travel into the new chat. It carries no diff content and it authorizes no path.",
        ),
      ),
    ),
    el(
      "section",
      { class: "stack stack-tight" },
      el(
        "div",
        { class: `banner ${armed ? "banner-warn" : "banner-info"}`, role: "status" },
        el("span", { class: "banner-title" }, armed ? "handoff armed" : "handoff not armed"),
        el(
          "span",
          { class: "banner-body" },
          armed
            ? `Turn ${nextTurn} will carry the handoff as a required context item and disarm afterwards. If it does not fit the budget, that build fails rather than sending a partial one.`
            : "Requests you build carry no session memory. A new chat would start from the task and the selected context alone.",
        ),
        el(
          "button",
          {
            class: `btn btn-sm ${armed ? "btn-ghost" : "btn-primary"}`,
            type: "button",
            onClick: () => void attempt(() => post("/api/handoff/arm", { on: !armed })),
          },
          armed ? "Disarm" : "Arm handoff",
        ),
      ),
      el(
        "p",
        { class: "hint" },
        "Arming also starts a new chat epoch, which is the badge the topbar and the turn rail show. Turns opened before it stay open and stay answerable.",
      ),
    ),
    el(
      "section",
      { class: "stack stack-tight" },
      el(
        "div",
        { class: "row row-tight" },
        el("span", { class: "label" }, "preview"),
        el("span", { class: "spacer" }),
        preview
          ? null
          : el(
              "button",
              {
                class: "btn btn-sm",
                type: "button",
                title: "Render the exact Markdown a build would send",
                onClick: () => void loadPreview(),
              },
              "Preview handoff",
            ),
      ),
      previewBlock(),
    ),
    el("hr", { class: "divider" }),
    el(
      "section",
      { class: "stack stack-tight" },
      el(
        "div",
        { class: "row row-tight" },
        el("span", { class: "label" }, "compactions"),
        el("span", { class: "count" }, String(state.compactions.length)),
        el("span", { class: "spacer" }),
        el(
          "button",
          {
            class: "btn btn-sm",
            type: "button",
            title: "Ask the chat to summarize this session into one digest",
            onClick: () => compactGate(nextTurn),
          },
          "Compact…",
        ),
      ),
      el(
        "p",
        { class: "hint" },
        "A compaction is an ordinary turn you paste into the chat like any other. When its reply arrives, the range it claims to cover is checked against the turn history this harness actually packed before anything is recorded. The newest recorded compaction then stands in for that range inside a handoff, quoted and attributed.",
      ),
      state.compactions.length
        ? el("div", { class: "list" }, state.compactions.map(compactionRow))
        : el(
            "div",
            { class: "empty" },
            el("div", { class: "empty-title" }, "None recorded"),
            el(
              "div",
              { class: "empty-hint" },
              "Compact once a session is long: the digest replaces the per-turn detail and keeps the handoff inside the budget.",
            ),
          ),
    ),
  ];
}

function paint(): void {
  sync();
  const state = snapshot();
  const key = JSON.stringify([
    state?.hasSession ?? false,
    state?.handoffArmed ?? false,
    state?.nextTurn ?? 0,
    state?.compactions ?? [],
    version,
  ]);
  if (key === painted) return;
  painted = key;
  render(host, ...content());
}

export function mount(target: HTMLElement): void {
  host = target;
  subscribe(paint);
  paint();
}
