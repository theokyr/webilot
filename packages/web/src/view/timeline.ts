/**
 * The transcript: one operator card and one model card per turn, oldest first.
 *
 * The snapshot carries only the newest accepted response, so the history is read back from the
 * persisted turn artifacts the server exposes under /api/session/turns. Those bytes are what the
 * harness itself wrote, and what it validated against `webilot/1` before writing, which is why the
 * operator side may wear `.verified` and the model side never may: every string that came out of a
 * response envelope is rendered through `untrusted()` or `.inert`, as text, always.
 */
import type {
  AskEntry,
  ContextAsk,
  ContextKind,
  PatchReview,
  ResponseAction,
  ResponseStatus,
  Snapshot,
  TemplateEntry,
  TurnInventory,
} from "@webilot/server";
import { getJson, getText } from "../api.js";
import {
  bytes,
  clock,
  el,
  mount as fill,
  openModal,
  tokens,
  untrusted,
  verified,
  type Child,
} from "../dom.js";
import { events, notify, snapshot, subscribe, ui } from "../state.js";
import { diffStats, renderDiff } from "./diff.js";
// Re-copying is an outbound disclosure: it goes through the one shared gate, never straight to
// the clipboard, and never through a route this module invents for itself.
import { copyGate } from "./dock.js";

interface PackedItem {
  id: string;
  kind: ContextKind;
  label: string;
  content: string;
  priority: number;
  estimatedTokens: number;
}
interface RequestArtifact {
  turnId: string;
  requestDigest: string;
  template: string;
  task: string;
  acceptanceCriteria: string[];
  constraints: { maxFiles: number; maxOutputTokens: number; allowedPaths: string[] };
  context: PackedItem[];
}
interface ResponseArtifact {
  turnId: string;
  status: ResponseStatus;
  summary: string;
  /** Optional prose the model addressed to the operator. */
  message?: string;
  actions: ResponseAction[];
  continuation: string | null;
}
interface Turn {
  turnId: string;
  request?: RequestArtifact;
  response?: ResponseArtifact;
  error?: string;
}
/** What the verified event log knows about a turn and the artifacts do not. */
interface Facts {
  builtAt?: string;
  answeredAt?: string;
  omitted: string[];
  stale: boolean;
  expired: boolean;
  discarded: boolean;
  rejected: number;
}

const STATUS: Record<ResponseStatus, string> = {
  complete: "pill-ok",
  needs_context: "pill-warn",
  partial: "pill-info",
};
const NOTHING: Facts = { omitted: [], stale: false, expired: false, discarded: false, rejected: 0 };
const parsed = new Map<string, unknown>();
// An envelope carries the template body, not its identifier. This recovers the identifier by an
// exact-byte join against the server's own list rather than by pattern-matching the prose.
const templateIds = new Map<string, string>();

let host: HTMLElement | null = null;
let records: Turn[] = [];
let inventoryKey = "";
let failure = "";
let loading = false;

const card = (kind: string, head: Child[], body: Child[]): HTMLElement =>
  el(
    "section",
    { class: kind ? `card ${kind}` : "card" },
    el("div", { class: "card-head" }, head),
    el("div", { class: "card-body" }, body),
  );

const trust = (...parts: Child[]): HTMLElement => el("div", { class: "trust-head" }, parts);

/** Model prose, badged with its provenance and rendered as text. The only way this module shows it. */
const fromChat = (label: string, value: string): Child[] => [
  trust(el("span", { class: "badge badge-untrusted" }, label)),
  untrusted(value),
];

/* ── loading ─────────────────────────────────────────────────────────────────────────────── */

async function artifact<T>(session: string, turnId: string, name: string): Promise<T> {
  const key = `${session}/${turnId}/${name}`;
  const held = parsed.get(key);
  // Turn artifacts are write-once — an identifier is never reused — so this can never go stale.
  if (held !== undefined) return held as T;
  const value = JSON.parse(await getText(`/api/session/turns/${turnId}/${name}`)) as T;
  parsed.set(key, value);
  return value;
}

async function sync(state: Snapshot): Promise<void> {
  const session = state.session?.id;
  if (!session) return;
  const key = [
    session,
    state.nextTurn,
    state.response?.turnId ?? "",
    state.openTurns.map((turn) => `${turn.turnId}.${turn.attempts}`).join(","),
  ].join("|");
  if (loading || key === inventoryKey) return;
  inventoryKey = key;
  loading = true;
  try {
    if (!templateIds.size)
      for (const entry of await getJson<TemplateEntry[]>("/api/templates"))
        templateIds.set(entry.text, entry.id);
    const inventory = await getJson<TurnInventory>("/api/session/turns");
    const next: Turn[] = [];
    for (const entry of inventory.turns) {
      const turn: Turn = { turnId: entry.turnId };
      try {
        if (entry.artifacts.includes("request.json"))
          turn.request = await artifact<RequestArtifact>(session, entry.turnId, "request.json");
        if (entry.artifacts.includes("response.json"))
          turn.response = await artifact<ResponseArtifact>(session, entry.turnId, "response.json");
      } catch (cause) {
        turn.error = String(cause);
      }
      next.push(turn);
    }
    // Numeric: turn 10000 sorts before 9999 as text, and identifiers are not fixed width.
    records = next.sort((a, b) => Number(a.turnId) - Number(b.turnId));
    failure = "";
  } catch (cause) {
    failure = String(cause);
  } finally {
    loading = false;
    notify();
  }
}

function turnFacts(): Map<string, Facts> {
  const map = new Map<string, Facts>();
  const get = (id: string): Facts => {
    const held = map.get(id) ?? { ...NOTHING, omitted: [] };
    map.set(id, held);
    return held;
  };
  for (const event of events()) {
    const id = typeof event.turnId === "string" ? event.turnId : "";
    if (event.type === "request_built" && id) {
      const facts = get(id);
      facts.builtAt = event.at;
      if (Array.isArray(event.omitted)) facts.omitted = event.omitted.map(String);
    } else if (event.type === "response_accepted" && id) {
      const facts = get(id);
      facts.answeredAt = event.at;
      facts.stale = event.resolvedStale === true;
    } else if (event.type === "response_rejected") {
      if (typeof event.boundTurnId === "string") get(event.boundTurnId).rejected++;
    } else if (event.type === "turn_discarded" && id) get(id).discarded = true;
    else if (event.type === "turn_expired" && id) get(id).expired = true;
  }
  return map;
}

/* ── operator card ───────────────────────────────────────────────────────────────────────── */

/** The exact bytes that were packed, read from the artifact rather than re-derived from a label. */
function showPacked(item: PackedItem): void {
  openModal(() =>
    el(
      "div",
      { class: "stack" },
      el("h2", { class: "h3 mono break" }, item.label),
      trust(
        el("span", { class: "badge badge-verified" }, "exact packed bytes"),
        el("span", { class: "pill pill-muted" }, item.kind),
        el(
          "span",
          { class: "dim num" },
          `${tokens(item.estimatedTokens)} tokens · priority ${item.priority}`,
        ),
      ),
      item.kind === "source"
        ? null
        : el(
            "p",
            { class: "hint" },
            "Only source context contributes to allowedPaths. This item authorized nothing.",
          ),
      el(
        "div",
        { class: "scroll", style: { "max-height": "60vh" } },
        el("pre", { class: "pre" }, item.content),
      ),
    ),
  );
}

function chips(request: RequestArtifact, facts: Facts): HTMLElement {
  return el(
    "div",
    { class: "row row-tight" },
    request.context.map((item) =>
      el(
        "button",
        {
          class: `chip chip-${item.kind}`,
          type: "button",
          title: "Show the exact bytes this item contributed",
          onClick: () => showPacked(item),
        },
        el("span", { class: "trunc" }, item.label),
        el("span", { class: "dim num" }, tokens(item.estimatedTokens)),
      ),
    ),
    facts.omitted.map((label) =>
      el(
        "span",
        { class: "chip chip-omitted", title: "Did not fit the budget and was omitted whole" },
        el("span", { class: "trunc" }, label),
      ),
    ),
  );
}

/**
 * No context budget appears anywhere in the contract, so this meter reports composition rather
 * than capacity: how much of what was sent is the source context that authorizes paths.
 */
function meter(request: RequestArtifact): HTMLElement {
  const total = request.context.reduce((n, item) => n + item.estimatedTokens, 0);
  const source = request.context
    .filter((item) => item.kind === "source")
    .reduce((n, item) => n + item.estimatedTokens, 0);
  const share = total ? Math.round((source / total) * 100) : 0;
  const paths = request.constraints.allowedPaths.length;
  return el(
    "div",
    { class: "stack stack-tight" },
    el(
      "div",
      { class: "meter" },
      el("div", { class: "meter-fill", style: { width: `${share}%` } }),
    ),
    el(
      "div",
      { class: "meter-label" },
      el("span", null, `${request.context.length} packed items · ${tokens(total)} tokens`),
      el("span", null, `${tokens(source)} source (${share}%) · ${paths} authorized paths`),
    ),
  );
}

function operatorCard(turn: Turn, state: Snapshot, facts: Facts): HTMLElement {
  const request = turn.request;
  const open = state.openTurns.find((entry) => entry.turnId === turn.turnId);
  return card(
    `card-operator${ui.selectedTurn === turn.turnId ? " is-selected" : ""}`,
    [
      el("span", { class: "turn-id" }, turn.turnId),
      el("span", { class: "label" }, "you"),
      request
        ? el(
            "span",
            { class: "pill pill-muted", title: request.template },
            templateIds.get(request.template) ?? "template",
          )
        : null,
      open ? el("span", { class: "pill pill-info" }, "open") : null,
      facts.discarded ? el("span", { class: "pill pill-stale" }, "discarded") : null,
      facts.expired ? el("span", { class: "pill pill-stale" }, "expired") : null,
      open?.destination ? el("span", { class: "turn-label" }, open.destination) : null,
      facts.rejected
        ? el("span", { class: "badge badge-warn" }, `${facts.rejected} rejected`)
        : null,
      el("span", { class: "spacer" }),
      facts.builtAt ? el("span", { class: "timeline-time" }, clock(facts.builtAt)) : null,
    ],
    [
      request
        ? el("div", { class: "break" }, request.task)
        : el("div", { class: "field-error" }, turn.error ?? "This request artifact is unreadable."),
      request?.acceptanceCriteria.length
        ? el(
            "ul",
            { class: "list" },
            request.acceptanceCriteria.map((line) => el("li", { class: "list-item" }, line)),
          )
        : null,
      request ? chips(request, facts) : null,
      request ? meter(request) : null,
      el(
        "div",
        { class: "row row-tight" },
        el("span", { class: "label" }, "digest"),
        el("span", { class: "digest select-all" }, request?.requestDigest.slice(0, 16) ?? "—"),
        el("span", { class: "spacer" }),
        request
          ? el(
              "button",
              {
                class: "btn btn-sm btn-ghost",
                type: "button",
                title: "Re-disclose the persisted request bytes. This allocates no turn.",
                onClick: () => copyGate(turn.turnId),
              },
              "⧉ Copy",
            )
          : null,
      ),
    ],
  );
}

/* ── action cards ────────────────────────────────────────────────────────────────────────── */

function patchCard(
  action: Extract<ResponseAction, { type: "patch" }>,
  turnId: string,
  review: PatchReview | undefined,
): HTMLElement {
  const local = diffStats(action.unifiedDiff);
  return card(
    "",
    [
      el("span", { class: "card-title" }, "patch"),
      el(
        "span",
        {
          class: "pill pill-muted num",
          title: "Measured in this browser to draw the diff. The local review below is authority.",
        },
        `${local.files} files · +${local.additions} −${local.deletions} · ${bytes(local.bytes)}`,
      ),
    ],
    [
      ...fromChat("summary · from web chat", action.summary),
      review
        ? el(
            "div",
            null,
            trust(
              el("span", { class: "badge badge-verified" }, "verified locally"),
              el("span", { class: "dim num" }, `reviewed ${clock(review.checkedAt)}`),
            ),
            verified(
              `${review.paths.length} files · +${review.additions} −${review.deletions} · ${bytes(review.bytes)}\n${review.paths.join("\n")}`,
            ),
          )
        : el(
            "p",
            { class: "hint" },
            "The local patch review is held for the accepted patch only, so this turn shows none.",
          ),
      renderDiff(action.unifiedDiff, turnId),
    ],
  );
}

function changeCard(
  action: Extract<ResponseAction, { type: "edit" | "write" | "delete" }>,
  review: PatchReview | undefined,
): HTMLElement {
  const target =
    action.type === "edit" ? `${action.path} · ${action.edits.length} edit(s)` : action.path;
  return card(
    "",
    [
      el("span", { class: "card-title" }, action.type),
      el("span", { class: "pill pill-muted num" }, target),
    ],
    [
      ...fromChat("summary · from web chat", action.summary),
      review
        ? el(
            "div",
            null,
            trust(
              el("span", { class: "badge badge-verified" }, "verified locally"),
              el("span", { class: "dim num" }, `reviewed ${clock(review.checkedAt)}`),
            ),
            verified(
              [
                `${review.paths.length} files · +${review.additions} −${review.deletions} · ${bytes(review.bytes)}`,
                ...review.paths,
                ...(review.unselected?.length
                  ? [`not selected as context: ${review.unselected.join(", ")}`]
                  : []),
                ...(review.warnings ?? []),
              ].join("\n"),
            ),
            el(
              "p",
              { class: "hint" },
              "The harness rendered the diff itself; review it in the Patch panel.",
            ),
          )
        : el("p", { class: "hint" }, "The local patch review is held for the accepted patch only."),
    ],
  );
}

function askCard(ask: ContextAsk, entry: AskEntry | undefined): HTMLElement {
  return el(
    "div",
    { class: `ask${entry ? ` is-${entry.status}` : ""}` },
    el(
      "div",
      { class: "ask-head" },
      el("span", { class: "ask-kind" }, entry?.kind ?? ("ask" in ask ? ask.ask : "file")),
      entry ? el("span", { class: "ask-display" }, entry.display) : null,
      entry ? el("span", { class: "badge badge-verified" }, "resolved locally") : null,
      entry?.refusal ? el("span", { class: "refusal" }, entry.refusal) : null,
    ),
    fromChat("reason · from web chat", ask.reason),
    el("p", { class: "hint" }, "Grant, narrow, or deny this ask in the Asks panel."),
  );
}

function commandCard(
  action: Extract<ResponseAction, { type: "request_command" }>,
  entry: AskEntry | undefined,
): HTMLElement {
  return card(
    "card-danger",
    [
      el("span", { class: "card-title" }, "command ask"),
      el("span", { class: "pill pill-warn" }, "no execution authority"),
      el("span", { class: "pill pill-muted" }, `expects ${action.expect}`),
      entry?.refusal ? el("span", { class: "refusal" }, entry.refusal) : null,
    ],
    [
      ...fromChat("purpose · from web chat", action.purpose),
      // One argument per row: a re-joined shell string is the artifact that lies about what runs.
      el(
        "div",
        { class: "argv" },
        action.argv.map((value, index) =>
          el(
            "div",
            { class: "argv-item" },
            el("span", { class: "argv-index" }, String(index)),
            el("span", { class: "argv-value" }, value),
          ),
        ),
      ),
      el(
        "p",
        { class: "hint" },
        "Webilot does not sandbox. Nothing runs from this card; approve an exact argument vector, or attach output, in the Asks panel.",
      ),
    ],
  );
}

function actionCard(
  action: ResponseAction,
  index: number,
  turnId: string,
  state: Snapshot,
): HTMLElement {
  // The identifier is the harness's own `<turnId>.<actionIndex>.<askIndex>`. A miss shows no local
  // resolution rather than inventing one; nothing here re-parses a display string back into a path.
  const ledger = (askIndex: number): AskEntry | undefined =>
    state.asks.find((ask) => ask.id === `${turnId}.${index}.${askIndex}`);
  switch (action.type) {
    case "patch":
      return patchCard(
        action,
        turnId,
        state.response?.turnId === turnId ? state.patchReview : undefined,
      );
    case "edit":
    case "write":
    case "delete":
      return changeCard(action, state.response?.turnId === turnId ? state.patchReview : undefined);
    case "request_context":
      return card(
        "",
        [
          el("span", { class: "card-title" }, "context asks"),
          el("span", { class: "count" }, String(action.requests.length)),
        ],
        action.requests.map((ask, askIndex) => askCard(ask, ledger(askIndex))),
      );
    case "request_command":
      return commandCard(action, ledger(0));
    case "compaction":
      return card(
        "",
        [
          el("span", { class: "card-title" }, "compaction"),
          el("span", { class: "badge badge-verified" }, "verified against packed history"),
        ],
        [
          verified(`covers turns ${action.coveredTurns.join(", ")}`),
          state.compactions
            .filter((record) => record.sourceTurnId === turnId)
            .map((record) =>
              el(
                "div",
                { class: "row row-tight" },
                el("span", { class: "label" }, "recorded"),
                el("span", { class: "digest select-all" }, record.sha256.slice(0, 16)),
                el("span", { class: "dim num" }, `through ${record.throughTurnId}`),
              ),
            ),
          ...fromChat("digest · from web chat", action.digest),
        ],
      );
    case "suggest_command":
      return card(
        "",
        [
          el("span", { class: "card-title" }, "suggested command"),
          el("span", { class: "badge badge-inert" }, "inert · never executed"),
          el("span", { class: "badge badge-untrusted" }, "from web chat"),
        ],
        [
          el("div", { class: "inert" }, action.command),
          untrusted(action.purpose),
          el(
            "p",
            { class: "hint" },
            "Webilot never executes a suggested command, in any configuration. There is no run control here, and there is none to enable.",
          ),
        ],
      );
    case "note":
      // Either spelling carries the same prose; which one arrived is a transport detail.
      return card("", [el("span", { class: "card-title" }, "note")], fromChat("note · from web chat", action.text ?? action.message ?? "")); // prettier-ignore
  }
}

/* ── model card ──────────────────────────────────────────────────────────────────────────── */

function bands(turn: Turn, state: Snapshot, facts: Facts): Child[] {
  if (!facts.stale) return [];
  const newer = state.openTurns
    .filter((entry) => Number(entry.turnId) > Number(turn.turnId))
    .at(-1)?.turnId;
  const orphaned = (turn.request?.constraints.allowedPaths ?? []).filter(
    (path) => !state.selections.some((selection) => selection.path === path),
  );
  const band = (title: string, body: string): HTMLElement =>
    el(
      "div",
      { class: "banner banner-stale", role: "status" },
      el("span", { class: "banner-title" }, title),
      el("span", { class: "banner-body" }, body),
    );
  return [
    band(
      "stale resolution",
      newer
        ? `answered turn ${turn.turnId} while ${newer} is open`
        : `answered turn ${turn.turnId}, which was not the newest turn built`,
    ),
    orphaned.length
      ? band(
          "authorization gap",
          `turn ${turn.turnId} authorized ${orphaned.join(", ")}, which is no longer in your context. Applying is not refused: that authorization came from your own selection when this request was built.`,
        )
      : null,
  ];
}

function modelCard(
  turn: Turn,
  response: ResponseArtifact,
  state: Snapshot,
  facts: Facts,
): HTMLElement {
  return card(
    `card-model${facts.stale ? " is-stale" : ""}`,
    [
      el("span", { class: "turn-id" }, turn.turnId),
      el("span", { class: "label" }, "model"),
      el("span", { class: `pill ${STATUS[response.status]}` }, response.status),
      el("span", { class: "spacer" }),
      facts.answeredAt ? el("span", { class: "timeline-time" }, clock(facts.answeredAt)) : null,
    ],
    [
      ...bands(turn, state, facts),
      ...fromChat("summary · from web chat", response.summary),
      // Prose the model addressed to the operator: the sentence beside a question, a caveat, or
      // a hand-back. Shown as chat, still labelled untrusted, and authorizing nothing.
      response.message
        ? card(
            "card-message",
            [
              el("span", { class: "card-title" }, "message"),
              el("span", { class: "badge badge-untrusted" }, "from web chat"),
            ],
            [untrusted(response.message)],
          )
        : null,
      response.actions.map((action, index) => actionCard(action, index, turn.turnId, state)),
      response.continuation === null
        ? null
        : card(
            "",
            [
              el("span", { class: "card-title" }, "continuation"),
              el("span", { class: "pill pill-info" }, "rides into the next request"),
            ],
            fromChat("continuation · from web chat", response.continuation),
          ),
    ],
  );
}

function unanswered(turn: Turn, state: Snapshot, facts: Facts): HTMLElement {
  const open = state.openTurns.some((entry) => entry.turnId === turn.turnId);
  return el(
    "div",
    { class: "empty" },
    el("div", { class: "empty-title" }, facts.rejected ? "No accepted reply" : "No reply yet"),
    el(
      "div",
      { class: "empty-hint" },
      facts.discarded
        ? "This turn was discarded. A reply to it will now be rejected."
        : facts.expired
          ? "The open-turn cap expired this turn. A reply to it will now be rejected."
          : open
            ? "Waiting for a reply. Paste one into the composer; it may arrive after a newer message."
            : "No reply was ever bound to this turn.",
    ),
  );
}

/* ── region ──────────────────────────────────────────────────────────────────────────────── */

function empty(title: string, hint: string): HTMLElement {
  return el(
    "div",
    { class: "empty empty-center" },
    el("div", { class: "empty-title" }, title),
    el("div", { class: "empty-hint" }, hint),
  );
}

function body(state: Snapshot): Child {
  const facts = turnFacts();
  const at = (turnId: string): Facts => facts.get(turnId) ?? NOTHING;
  if (!records.length)
    return loading
      ? el("div", { class: "skeleton" })
      : empty(
          "Nothing has been sent yet",
          "Attach files with ＋, write what you want done, and send.",
        );
  return records.map((turn) => [
    operatorCard(turn, state, at(turn.turnId)),
    turn.response
      ? modelCard(turn, turn.response, state, at(turn.turnId))
      : unanswered(turn, state, at(turn.turnId)),
  ]);
}

function render(): void {
  if (!host) return;
  const state = snapshot();
  if (!state?.hasSession) {
    fill(host, empty("No session is open", "Pick one on the left, or start a new chat."));
    return;
  }
  void sync(state);
  fill(
    host,
    el(
      "div",
      { class: "timeline" },
      failure
        ? el(
            "div",
            { class: "banner banner-warn", role: "status" },
            el("span", { class: "banner-title" }, "The transcript is incomplete"),
            el("span", { class: "banner-body" }, failure),
            el(
              "button",
              {
                class: "btn btn-sm btn-ghost",
                type: "button",
                onClick: () => {
                  inventoryKey = "";
                  notify();
                },
              },
              "Retry",
            ),
          )
        : null,
      body(state),
    ),
  );
}

export function mount(container: HTMLElement): void {
  host = container;
  subscribe(render);
  render();
}
