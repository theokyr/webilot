/**
 * The patch tab: the local review of the accepted patch, the complete diff, and the apply gate.
 *
 * Nothing here decides anything about a patch. Paths, byte size, line counts and fingerprints are
 * the harness's own `PatchReview`; the diff is parsed for display only; the two buttons post to the
 * engine and report its sentence back word for word. That matters most at apply time, where the
 * engine re-fingerprints the reviewed paths and refuses if any of them moved — an operator who
 * reads a paraphrase of that refusal learns the wrong thing about their own worktree.
 */

import type { FileFingerprint, PatchReview, Snapshot } from "@webilot/server";
import { ApiFailure, getText, post } from "../api.js";
import {
  ago,
  bytes,
  clock,
  el,
  mount as render,
  openModal,
  untrusted,
  type Child,
} from "../dom.js";
import { clearError, setNotice, snapshot, subscribe } from "../state.js";
import { renderDiff } from "./diff.js";

/** Matched to explain, never to reword: the sentence itself is always shown as the engine wrote it. */
const GUARD = "Affected files changed since patch check; run /check again";

let host: HTMLElement;
let diff: string | null = null;
let diffAt = -1;
let diffError = "";
let loading = false;
let failure: { op: string; message: string } | null = null;
let painted = "";

const say = (cause: unknown): string =>
  cause instanceof ApiFailure ? cause.message : String(cause);

async function load(at: number): Promise<void> {
  loading = true;
  diffAt = at;
  try {
    diff = await getText("/api/session/patch");
    diffError = "";
  } catch (cause) {
    diff = null;
    diffError = say(cause);
  } finally {
    loading = false;
    paint();
  }
}

/** The snapshot carries `patchRev` instead of the diff body, so the body follows that marker. */
function sync(state: Snapshot | null): void {
  const at = state?.patchRev;
  if (at === undefined) {
    diff = null;
    diffAt = -1;
    diffError = "";
    return;
  }
  if (at !== diffAt && !loading) void load(at);
}

async function run(op: "check" | "apply"): Promise<void> {
  clearError();
  failure = null;
  paint();
  try {
    await post(`/api/patch/${op}`);
    setNotice(
      op === "check"
        ? "Checked: the affected paths were re-fingerprinted and git apply --check passed."
        : "Applied: the patch was written into the working tree.",
    );
  } catch (cause) {
    failure = { op, message: say(cause) };
  }
  paint();
}

function fingerprint(print: FileFingerprint): string {
  if (!print.exists) return "absent — this patch creates it";
  if (print.target !== undefined) return `${print.kind} → ${print.target}`;
  return print.sha256 ? `${print.kind} ${print.sha256.slice(0, 16)}` : print.kind;
}

function tally(review: PatchReview): string {
  const files = review.paths.length === 1 ? "1 file" : `${review.paths.length} files`;
  return `${files} · +${review.additions} −${review.deletions} · ${bytes(review.bytes)}`;
}

function facts(review: PatchReview): HTMLElement {
  return el(
    "section",
    { class: "stack stack-tight" },
    el(
      "div",
      { class: "trust-head" },
      el("span", { class: "badge badge-verified" }, "verified locally"),
      el(
        "span",
        { class: "dim num" },
        `checked ${clock(review.checkedAt)} · ${ago(review.checkedAt)} ago`,
      ),
    ),
    el(
      "div",
      { class: "verified" },
      el("div", { class: "strong num" }, tally(review)),
      // Every affected path appears here with the bytes recorded for it, so the list of files and
      // the state each one was in when it was checked are one fact rather than two.
      el(
        "div",
        { class: "kv" },
        review.fingerprints.flatMap((print) => [
          el("span", { class: "kv-key path" }, print.path),
          el("span", { class: "kv-value num break" }, fingerprint(print)),
        ]),
      ),
    ),
    el(
      "p",
      { class: "hint" },
      "Counted on this machine from the patch bytes. The fingerprints were taken when the patch was checked; applying re-reads exactly these paths and refuses if any of them changed since.",
    ),
  );
}

/** The chat's own account of its patch, kept apart from every number above it. */
function claim(state: Snapshot): Child {
  const response = state.response;
  if (!response) return null;
  const summary = response.actions.flatMap((a) => (a.type === "patch" ? [a.summary] : []))[0];
  const text = summary ?? response.summary;
  if (!text) return null;
  return el(
    "section",
    { class: "stack stack-tight" },
    el(
      "div",
      { class: "trust-head" },
      el("span", { class: "badge badge-untrusted" }, "untrusted · from web chat"),
      el("span", { class: "dim num" }, `turn ${response.turnId}`),
    ),
    untrusted(text),
    el(
      "p",
      { class: "hint" },
      "Prose the chat wrote about its own patch. Nothing above was derived from it, and nothing checked it against the diff below.",
    ),
  );
}

function body(turnId: string): Child {
  if (loading) return el("div", { class: "skeleton" });
  if (diffError)
    return el(
      "div",
      { class: "banner banner-danger", role: "status" },
      el("span", { class: "banner-title" }, "the diff could not be fetched"),
      el("span", { class: "banner-body" }, diffError),
      el(
        "button",
        {
          class: "btn btn-sm btn-ghost",
          type: "button",
          onClick: () => {
            diffAt = -1;
            paint();
          },
        },
        "Retry",
      ),
    );
  if (diff === null) return null;
  return el(
    "div",
    { class: "stack stack-tight" },
    // Whole, always. A long patch scrolls and its file sections collapse; neither ever cuts bytes.
    el("div", { class: "scroll", style: { "max-height": "56vh" } }, renderDiff(diff, turnId)),
    el(
      "p",
      { class: "hint" },
      "The complete combined diff, exactly as the harness holds it. Sections collapse; nothing here is truncated.",
    ),
  );
}

function gate(review: PatchReview): void {
  openModal((close) => {
    const go = el(
      "button",
      {
        class: "btn btn-danger",
        type: "button",
        disabled: true,
        onClick: () => {
          close();
          void run("apply");
        },
      },
      "Apply to the working tree",
    );
    const read = el("input", {
      type: "checkbox",
      onChange: (event) => {
        go.disabled = !(event.target as HTMLInputElement).checked;
      },
    });
    return el(
      "div",
      { class: "stack" },
      el("h2", { class: "h3" }, "Apply this patch"),
      el(
        "div",
        { class: "banner banner-danger" },
        el("span", { class: "banner-title" }, "this writes to your working tree"),
        el(
          "span",
          { class: "banner-body" },
          "git apply rewrites the files below on disk. Webilot does not stash, reset, or restore anything before or after, so uncommitted work in those files is yours to protect.",
        ),
      ),
      el(
        "div",
        { class: "gate-list" },
        review.paths.map((path) => el("div", { class: "path" }, path)),
      ),
      el("div", { class: "num dim" }, tally(review)),
      el(
        "label",
        { class: "checkbox" },
        read,
        el("span", null, "I have read the complete diff and accept these writes."),
      ),
      el(
        "div",
        { class: "row right" },
        el("button", { class: "btn btn-ghost", type: "button", onClick: close }, "Cancel"),
        go,
      ),
    );
  });
}

function refusal(): Child {
  if (!failure) return null;
  return el(
    "div",
    { class: "stack stack-tight" },
    el(
      "div",
      { class: "banner banner-danger", role: "status" },
      el("span", { class: "banner-title" }, `${failure.op} refused`),
      // The engine's own sentence. It names the boundary that refused, and it is what the
      // operator must recognise the next time they see it.
      el("span", { class: "banner-body" }, failure.message),
      el(
        "button",
        {
          class: "btn btn-sm btn-ghost",
          type: "button",
          onClick: () => {
            failure = null;
            paint();
          },
        },
        "Dismiss",
      ),
    ),
    failure.message === GUARD
      ? el(
          "p",
          { class: "hint" },
          "Something wrote to one of the reviewed paths after the check: an editor, a build, a command you ran. The recorded fingerprints no longer describe the worktree, so the review is refused rather than applied over changes nobody looked at. Check re-reads those paths; it is the same action as /check in the terminal.",
        )
      : null,
  );
}

function controls(review: PatchReview | undefined): HTMLElement {
  const shown = diff !== null;
  const why = !review
    ? "There is no local review to apply against; run Check first."
    : !shown
      ? "The complete diff is not on screen, so there is nothing to have read."
      : "";
  return el(
    "div",
    { class: "stack stack-tight" },
    el(
      "div",
      { class: "row row-tight" },
      el(
        "button",
        {
          class: "btn btn-sm",
          type: "button",
          title: "Re-fingerprint the affected paths and re-run git apply --check.",
          onClick: () => void run("check"),
        },
        "Check",
      ),
      el("span", { class: "spacer" }),
      el(
        "button",
        {
          class: "btn btn-danger",
          type: "button",
          disabled: !review || !shown,
          title: why || "Confirm once more, then git apply writes these files.",
          onClick: () => {
            if (review) gate(review);
          },
        },
        "Apply…",
      ),
    ),
    why ? el("p", { class: "hint" }, why) : null,
  );
}

function content(state: Snapshot | null): Child[] {
  if (!state?.hasSession)
    return [
      el(
        "div",
        { class: "empty" },
        el("div", { class: "empty-title" }, "No session is open"),
        el("div", { class: "empty-hint" }, "Pick one on the left, or start a new chat."),
      ),
    ];
  if (state.patchRev === undefined)
    return [
      el(
        "div",
        { class: "empty" },
        el("div", { class: "empty-title" }, "No accepted patch"),
        el(
          "div",
          { class: "empty-hint" },
          "A reply carrying a patch action lands here once it binds a turn and passes the path, file-count and git-apply checks. Until then there is nothing to review and nothing to apply.",
        ),
      ),
    ];
  const review = state.patchReview;
  const turnId = state.response?.turnId ?? "patch";
  return [
    el(
      "div",
      { class: "row row-tight" },
      el("span", { class: "turn-id" }, turnId),
      el("span", { class: "pill pill-info" }, "accepted patch"),
      state.response?.resolvedStale
        ? el(
            "span",
            {
              class: "badge badge-stale",
              title: "This reply answered an older turn than the newest one open.",
            },
            "stale resolution",
          )
        : null,
    ),
    review
      ? facts(review)
      : el(
          "div",
          { class: "banner banner-warn", role: "status" },
          el("span", { class: "banner-title" }, "no local review"),
          el(
            "span",
            { class: "banner-body" },
            "Running a command invalidates the review, because a validation command routinely writes files. Check re-establishes it.",
          ),
        ),
    claim(state),
    body(turnId),
    refusal(),
    controls(review),
  ];
}

function paint(): void {
  const state = snapshot();
  sync(state);
  const key = JSON.stringify([
    state?.hasSession ?? false,
    state?.patchRev ?? null,
    state?.patchReview ?? null,
    state?.response ?? null,
    diff === null ? null : diff.length,
    diffError,
    loading,
    failure,
  ]);
  if (key === painted) return;
  painted = key;
  render(host, ...content(state));
}

export function mount(target: HTMLElement): void {
  host = target;
  subscribe(paint);
  paint();
}
