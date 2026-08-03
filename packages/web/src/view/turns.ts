/**
 * The open-turn rail.
 *
 * A turn is opened by a build and stays open until a reply binds it, so several open at once is
 * the ordinary state of a session rather than a fault. Re-copying reads the persisted artifact and
 * allocates nothing; that is stated on the control itself, because the counter is the part of the
 * workflow operators mistrust.
 */

import type { OpenTurn } from "@webilot/server";
import { attempt, post } from "../api.js";
import { ago, el, mount as replace, openModal } from "../dom.js";
import { setUi, snapshot, subscribe, ui } from "../state.js";
// Re-copying is an outbound disclosure, so it goes through the shared gate — the same one the
// first copy of a turn passes. There is deliberately no second copy path in this module.
import { copyGate } from "./dock.js";

let region: HTMLElement;
let painted = "";

function discard(turn: OpenTurn): void {
  openModal((close) => {
    const reason = el("input", {
      class: "input",
      placeholder: "reason (optional)",
      spellcheck: false,
      autocomplete: "off",
    });
    return el(
      "div",
      { class: "stack" },
      el("h2", { class: "h3" }, `Discard turn ${turn.turnId}`),
      el(
        "p",
        { class: "hint" },
        "A reply written for this turn will be rejected afterwards, and the identifier is never reused. Nothing already accepted or applied is affected.",
      ),
      reason,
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
              const text = reason.value.trim();
              close();
              void attempt(() =>
                post(
                  `/api/turns/${encodeURIComponent(turn.turnId)}/discard`,
                  text ? { reason: text } : {},
                ),
              );
            },
          },
          "Discard",
        ),
      ),
    );
  });
}

function label(turn: OpenTurn): HTMLInputElement {
  const current = turn.destination ?? "";
  const input = el("input", {
    class: "input input-sm",
    value: current,
    placeholder: "destination, e.g. chat B",
    title: "Where you pasted this turn. A local label; it never enters an envelope.",
    spellcheck: false,
    autocomplete: "off",
    maxLength: 60,
    onKeyDown: (event) => {
      if (event.key === "Enter") input.blur();
    },
    onBlur: () => {
      const next = input.value.trim();
      if (next === current) return;
      void attempt(() =>
        post(`/api/turns/${encodeURIComponent(turn.turnId)}/label`, { destination: next }),
      );
    },
  });
  return input;
}

function row(turn: OpenTurn, newest: boolean): HTMLElement {
  const selected = ui.selectedTurn === turn.turnId;
  return el(
    "li",
    { class: `turn${selected ? " is-active" : ""}` },
    el(
      "div",
      { class: "row row-tight" },
      el(
        "button",
        {
          class: "list-item-title turn-id",
          type: "button",
          title: "Focus this turn in the timeline",
          onClick: () => setUi({ selectedTurn: selected ? null : turn.turnId }),
        },
        turn.turnId,
      ),
      newest ? el("span", { class: "badge badge-ok" }, "newest") : null,
      turn.attempts > 0
        ? el(
            "span",
            {
              class: "badge badge-warn",
              title: "Rejected candidates. The turn stayed open and is still retryable.",
            },
            `${turn.attempts} rejected`,
          )
        : null,
      el("span", { class: "spacer" }),
      el("span", { class: "turn-meta num" }, `${ago(turn.builtAt)} old`),
    ),
    el(
      "div",
      { class: "digest", title: `request digest ${turn.requestDigest}` },
      turn.requestDigest.slice(0, 12),
    ),
    label(turn),
    el(
      "div",
      { class: "turn-actions" },
      el(
        "button",
        {
          class: "btn btn-sm btn-ghost",
          type: "button",
          title: "Re-disclose the persisted request bytes. This allocates no turn.",
          onClick: () => copyGate(turn.turnId),
        },
        "⧉ Copy · free",
      ),
      el("span", { class: "spacer" }),
      el(
        "button",
        {
          class: "btn btn-sm btn-danger",
          type: "button",
          title: "Stop accepting replies for this turn",
          onClick: () => discard(turn),
        },
        "Discard",
      ),
    ),
  );
}

function render(): void {
  const state = snapshot();
  const session = state?.session;
  const turns = state?.openTurns ?? [];
  const key = JSON.stringify([
    state?.hasSession ?? false,
    turns,
    state?.activeTurnId,
    session,
    ui.selectedTurn,
  ]);
  if (key === painted) return;
  painted = key;
  if (!state?.hasSession) {
    replace(
      region,
      el(
        "div",
        { class: "empty" },
        el("div", { class: "empty-title" }, "No session"),
        el("div", { class: "empty-hint" }, "Open a session to build and track turns."),
      ),
    );
    return;
  }
  replace(
    region,
    el(
      "div",
      { class: "row row-tight rail-actions" },
      el("span", { class: "label" }, "open"),
      el("span", { class: "count" }, String(turns.length)),
      el("span", { class: "spacer" }),
      session
        ? el(
            "span",
            {
              class: "pill pill-info num",
              title: "Chat epoch: how many web chats this session has been carried across.",
            },
            `chat #${session.chatEpoch} · since ${session.epochStartTurn}`,
          )
        : null,
    ),
    turns.length
      ? el(
          "ul",
          { class: "list rail-list" },
          ...turns.map((turn) => row(turn, turn.turnId === state.activeTurnId)),
        )
      : el(
          "div",
          { class: "empty" },
          el("div", { class: "empty-title" }, "No open turns"),
          el(
            "div",
            { class: "empty-hint" },
            "Send a message from the composer. What it opens stays here until a reply comes back for it.",
          ),
        ),
    el(
      "p",
      { class: "hint" },
      "Keeping several turns open is normal and safe: each one is bound by its own request digest and judged against its own constraints. Only Build allocates a turn — copying, discarding and labelling never do.",
    ),
  );
}

export function mount(host: HTMLElement): void {
  region = host;
  subscribe(render);
  // Ages are the point of this rail, so repaint on the clock as well as on state — but never
  // while the operator is inside it, since a repaint would take the label field's focus away.
  setInterval(() => {
    if (region.contains(document.activeElement)) return;
    painted = "";
    render();
  }, 30000);
  render();
}
