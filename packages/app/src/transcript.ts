/**
 * The transcript: persisted turn artifacts and the event log reduced to view models.
 *
 * Everything here is derived from what the harness itself wrote and validated. Model-authored
 * strings are flagged `untrusted` at the moment a row is constructed, so no renderer downstream
 * has to remember which side of the trust boundary a string came from.
 *
 * Types are derived from the application service rather than declared against `@webilot/domain`,
 * which is not a dependency of this extension and must not become one to type a rendering.
 */
import type { Engine, ReceiveResult } from "@webilot/core";
import type {
  ActionCardView,
  ActionRowView,
  AskView,
  DiffLineView,
  ModelTurnView,
  OperatorTurnView,
  SearchHitView,
  TurnView,
} from "./contract.js";

type SessionState = Engine["state"];
type ResponseEnvelope = ReceiveResult["response"];
type ResponseAction = ResponseEnvelope["actions"][number];
type AskEntry = SessionState["askLedger"][number];

/** The fields a rendering reads from a persisted request artifact. */
export interface RequestArtifact {
  turnId: string;
  requestDigest: string;
  template: string;
  task: string;
  acceptanceCriteria: string[];
  constraints: { maxFiles: number; maxOutputTokens: number; allowedPaths: string[] };
  context: { kind: string; label: string; estimatedTokens: number; content?: string }[];
}

export interface ResponseArtifact {
  turnId: string;
  status: string;
  summary: string;
  message?: string;
  actions: ResponseAction[];
  continuation: string | null;
}

export interface EventLike {
  type: string;
  at?: string;
  [key: string]: unknown;
}

/** What the verified event log knows about a turn and the artifacts do not. */
export interface TurnFacts {
  builtAt?: string;
  answeredAt?: string;
  stale: boolean;
  expired: boolean;
  discarded: boolean;
  applied: boolean;
  rejected: number;
}

const NOTHING: TurnFacts = {
  stale: false,
  expired: false,
  discarded: false,
  applied: false,
  rejected: 0,
};

export function turnFacts(events: EventLike[]): Map<string, TurnFacts> {
  const map = new Map<string, TurnFacts>();
  const get = (id: string): TurnFacts => {
    const held = map.get(id) ?? { ...NOTHING };
    map.set(id, held);
    return held;
  };
  for (const event of events) {
    const id = typeof event.turnId === "string" ? event.turnId : "";
    if (!id && event.type !== "response_rejected") continue;
    if (event.type === "request_built") {
      if (typeof event.at === "string") get(id).builtAt = event.at;
      else get(id);
    } else if (event.type === "response_accepted") {
      const facts = get(id);
      if (typeof event.at === "string") facts.answeredAt = event.at;
      facts.stale = event.resolvedStale === true;
    } else if (event.type === "response_rejected") {
      if (typeof event.boundTurnId === "string") get(event.boundTurnId).rejected++;
    } else if (event.type === "turn_discarded") get(id).discarded = true;
    else if (event.type === "turn_expired") get(id).expired = true;
    else if (event.type === "patch_applied" && event.code === 0) get(id).applied = true;
  }
  return map;
}

/** Ordered unique turn identifiers, numerically: turn 10000 sorts before 9999 as text. */
export function turnIds(events: EventLike[]): string[] {
  const ids = new Set<string>();
  for (const event of events)
    if (event.type === "request_built" && typeof event.turnId === "string") ids.add(event.turnId);
  return [...ids].sort((a, b) => Number(a) - Number(b));
}

/** Model prose, labelled where it is constructed. Prose renders as markdown; artifacts do not. */
const chat = (label: string, text: string): ActionRowView => ({
  label: `${label} · from web chat`,
  text,
  untrusted: true,
  markdown: true,
});
/** A model-authored literal artifact — an argument vector, a shell string — kept byte-exact. */
const chatLiteral = (label: string, text: string): ActionRowView => ({
  label: `${label} · from web chat`,
  text,
  untrusted: true,
  markdown: false,
});
const local = (label: string, text: string): ActionRowView => ({
  label,
  text,
  untrusted: false,
  markdown: false,
});

export function diffLines(unifiedDiff: string): DiffLineView[] {
  const lines = unifiedDiff.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((text) => {
    if (text.startsWith("@@")) return { kind: "hunk", text };
    if (text.startsWith("+++") || text.startsWith("---") || text.startsWith("diff "))
      return { kind: "meta", text };
    if (text.startsWith("+")) return { kind: "add", text };
    if (text.startsWith("-")) return { kind: "del", text };
    return { kind: "ctx", text };
  });
}

export function diffStats(unifiedDiff: string): {
  files: number;
  additions: number;
  deletions: number;
} {
  let files = 0;
  let additions = 0;
  let deletions = 0;
  for (const line of unifiedDiff.split("\n")) {
    if (line.startsWith("+++")) files++;
    else if (line.startsWith("+") && !line.startsWith("+++")) additions++;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions++;
  }
  return { files, additions, deletions };
}

const card = (title: string, badges: string[], rows: ActionRowView[]): ActionCardView => ({
  title,
  badges,
  rows,
  danger: false,
  asks: [],
  diff: [],
  offerApply: false,
  grantAll: 0,
});

function askView(id: string, ledger: AskEntry[], reason: string, fallback: string): AskView {
  // `<turnId>.<actionIndex>.<askIndex>` is the harness's own identifier. A miss shows no local
  // resolution rather than re-parsing the model's own string into a path.
  const entry = ledger.find((e) => e.id === id);
  const pending = entry?.status === "pending";
  // The engine persists the operator's own search hits on the entry, so they survive reloads.
  const hits: SearchHitView[] | undefined =
    pending && entry.kind === "search" ? entry.hits : undefined;
  return {
    id,
    kind: entry?.kind ?? fallback,
    display: entry?.display ?? "(not resolved locally)",
    status: entry?.status ?? "unresolved",
    ...(entry?.refusal ? { refusal: entry.refusal } : {}),
    reason,
    // Every pending ask keeps at least one real affordance: a file ask grants, a search ask
    // searches, and any of them — command asks included — can be refused with a typed reason.
    canGrant: pending && entry.kind === "file",
    canSearch: pending && entry.kind === "search",
    canDeny: pending,
    ...(hits ? { hits } : {}),
  };
}

export function actionCards(
  response: ResponseArtifact,
  state: SessionState,
  activeReviewedTurn: string | undefined,
  applied: boolean,
  /** The turn whose patch is held, reviewed or not: apply re-checks a review that went stale. */
  activePatchTurn: string | undefined = activeReviewedTurn,
): ActionCardView[] {
  const turnId = response.turnId;
  const firstChange = response.actions.findIndex(
    (action) =>
      action.type === "patch" ||
      action.type === "edit" ||
      action.type === "write" ||
      action.type === "delete",
  );
  return response.actions.map((action, index) => {
    switch (action.type) {
      case "patch":
      case "edit":
      case "write":
      case "delete": {
        // The harness renders one diff from every change action of a turn and reviews that, so
        // the first change card carries it; the model's own diff is shown only where no review is held.
        const review = activeReviewedTurn === turnId ? state.patchReview : undefined;
        const first = index === firstChange;
        const held = first && activePatchTurn === turnId ? state.activePatch : undefined;
        const reviewed = held;
        const shown = reviewed ?? (action.type === "patch" ? action.unifiedDiff : undefined);
        const stats = shown ? diffStats(shown) : undefined;
        const target =
          action.type === "patch"
            ? `${stats?.files ?? 0} file(s)`
            : action.type === "edit"
              ? `${action.path} · ${action.edits.length} edit(s)`
              : action.path;
        return {
          ...card(
            action.type === "patch" ? "patch" : action.type,
            [
              stats ? `${target} · +${stats.additions} −${stats.deletions}` : target,
              ...(first
                ? [
                    applied
                      ? "applied to the worktree"
                      : review
                        ? "verified locally"
                        : "no local patch review is held for this turn",
                  ]
                : []),
            ],
            [
              chat("summary", action.summary),
              ...(first && review ? [local("verified paths", review.paths.join("\n"))] : []),
              ...(first && review?.unselected?.length
                ? [
                    local(
                      "not selected as context",
                      `${review.unselected.join("\n")}\nThe model changed these without being shown them. Review before applying.`,
                    ),
                  ]
                : []),
              ...(first && review?.repairs?.length
                ? [
                    local(
                      "located loosely",
                      review.repairs
                        .map(
                          (r) =>
                            `${r.path}:${r.line} edit ${r.edit} · ${r.tier.replaceAll("_", " ")}`,
                        )
                        .join("\n"),
                    ),
                  ]
                : []),
              ...(first && review?.warnings?.length
                ? [local("warnings", review.warnings.join("\n"))]
                : []),
            ],
          ),
          diff: shown ? diffLines(shown) : [],
          // An applied patch retires its buttons: the worktree already contains the change, so
          // the preview would stage patched files and git would rightly refuse the re-apply.
          offerApply: first && activePatchTurn === turnId && !applied,
        };
      }
      case "request_context": {
        const asks = action.requests.map((ask, askIndex) =>
          askView(
            `${turnId}.${index}.${askIndex}`,
            state.askLedger,
            ask.reason,
            "ask" in ask ? ask.ask : "file",
          ),
        );
        return {
          ...card("context asks", [`${action.requests.length} ask(s)`], []),
          asks,
          // One gesture is only worth offering when it saves gestures.
          grantAll:
            asks.filter((ask) => ask.canGrant).length >= 2
              ? asks.filter((ask) => ask.canGrant).length
              : 0,
        };
      }
      case "request_command":
        return {
          ...card(
            "command ask",
            ["no execution authority here", `expects ${action.expect}`],
            [
              chat("purpose", action.purpose),
              // One argument per row: a re-joined shell string is the artifact that lies
              // about what runs.
              chatLiteral("argv", action.argv.map((value, i) => `${i}  ${value}`).join("\n")),
              local(
                "note",
                "Webilot does not sandbox and runs nothing from this chat. Run the vector yourself if you choose, and paste what matters into your next message; or refuse the ask.",
              ),
            ],
          ),
          danger: true,
          asks: [askView(`${turnId}.${index}.0`, state.askLedger, action.purpose, "command")],
        };
      case "compaction":
        return card(
          "compaction",
          ["covered turns verified against packed history"],
          [
            local("covers turns", action.coveredTurns.join(", ")),
            ...state.compactions
              .filter((record) => record.sourceTurnId === turnId)
              .map((record) =>
                local("recorded", `${record.sha256.slice(0, 16)} through ${record.throughTurnId}`),
              ),
            chat("digest", action.digest),
          ],
        );
      case "suggest_command":
        return card(
          "suggested command",
          ["inert · never executed"],
          [
            chatLiteral("command", action.command),
            chat("purpose", action.purpose),
            local("note", "Webilot never executes a suggested command, in any configuration."),
          ],
        );
      case "note":
        // Either spelling carries the same prose; which one arrived is a transport detail.
        return card("note", [], [chat("note", action.text ?? action.message ?? "")]);
    }
  });
}

export interface TranscriptSources {
  events: EventLike[];
  state: SessionState;
  /** Reads a persisted turn artifact by name; throws when it does not exist. */
  read: (turnId: string, name: string) => Promise<string>;
  /** Maps a template's exact body back to its identifier by byte-equal join, never by pattern. */
  templateIdOf: (text: string) => string | undefined;
}

export async function buildTranscript(sources: TranscriptSources): Promise<TurnView[]> {
  const facts = turnFacts(sources.events);
  const open = new Map(sources.state.openTurns.map((turn) => [turn.turnId, turn]));
  const reviewed = sources.state.patchReview ? sources.state.activeRequest?.turnId : undefined;
  const patchTurn = sources.state.activePatch ? sources.state.activeRequest?.turnId : undefined;
  let previousTask: string | undefined;
  const views: TurnView[] = [];
  for (const turnId of turnIds(sources.events)) {
    const at = facts.get(turnId) ?? { ...NOTHING };
    const view: TurnView = { turnId };
    try {
      const request = JSON.parse(await sources.read(turnId, "request.json")) as RequestArtifact;
      const openTurn = open.get(turnId);
      const message = request.context.find((item) => item.label === `operator:${turnId}`)?.content;
      const operator: OperatorTurnView = {
        turnId,
        task: request.task,
        ...(message ? { message } : {}),
        taskChanged: request.task !== previousTask,
        criteria: request.acceptanceCriteria,
        templateId: sources.templateIdOf(request.template) ?? "template",
        items: request.context.map((item) => ({
          kind: item.kind,
          label: item.label,
          tokens: item.estimatedTokens,
        })),
        allowedPaths: request.constraints.allowedPaths,
        digest: request.requestDigest.slice(0, 16),
        open: openTurn !== undefined,
        expired: at.expired,
        discarded: at.discarded,
        rejected: at.rejected,
        ...(at.builtAt ? { builtAt: at.builtAt } : {}),
        ...(openTurn?.destination ? { destination: openTurn.destination } : {}),
      };
      view.operator = operator;
      previousTask = request.task;
    } catch (cause) {
      view.error = `This request artifact is unreadable: ${String(cause)}`;
    }
    try {
      const response = JSON.parse(await sources.read(turnId, "response.json")) as ResponseArtifact;
      const model: ModelTurnView = {
        turnId,
        status: response.status,
        summary: response.summary,
        ...(response.message ? { message: response.message } : {}),
        stale: at.stale,
        applied: at.applied,
        ...(at.answeredAt ? { answeredAt: at.answeredAt } : {}),
        actions: actionCards(response, sources.state, reviewed, at.applied, patchTurn),
        ...(response.continuation === null ? {} : { continuation: response.continuation }),
      };
      view.model = model;
    } catch {
      /* an unanswered turn simply has no model side */
    }
    views.push(view);
  }
  return views;
}
