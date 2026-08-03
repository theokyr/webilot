import { selectionLabel, type Engine, type RepositoryInfo } from "@webilot/core";
import type { Snapshot } from "./contract.js";

export interface SnapshotView {
  repo: RepositoryInfo;
  rev: number;
  busy: boolean;
  skills: string[];
  /** The bound turn of the accepted response was not the newest open one. */
  resolvedStale: boolean;
  /** The rev at which the active patch last changed. */
  patchRev: number;
}

/**
 * Every array and object is copied. The engine mutates `openTurns` entries, ask entries, and
 * selections in place, and a snapshot can sit in a client's send queue across several of those
 * mutations, so a shared reference would silently rewrite an already-queued view.
 */
export function toSnapshot(engine: Engine, view: SnapshotView): Snapshot {
  const base: Snapshot = {
    rev: view.rev,
    busy: view.busy,
    hasSession: engine.hasSession(),
    repo: {
      root: view.repo.root,
      name: view.repo.rootName,
      branch: view.repo.branch,
      dirty: view.repo.dirty,
    },
    task: "",
    acceptanceCriteria: [],
    systemPrompt: "",
    template: "implement",
    selections: [],
    skills: { available: [...view.skills], selected: [] },
    nextTurn: 1,
    openTurns: [],
    asks: [],
    compactions: [],
    handoffArmed: false,
  };
  if (!engine.hasSession()) return base;
  const state = engine.state;
  const response = state.activeResponse;
  return {
    ...base,
    session: {
      id: state.sessionId,
      ...(state.name ? { name: state.name } : {}),
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      chatEpoch: state.chatEpoch,
      epochStartTurn: state.epochStartTurn,
    },
    task: state.task,
    acceptanceCriteria: [...state.acceptanceCriteria],
    systemPrompt: state.systemPrompt,
    template: state.template,
    selections: state.selections.map((selection, index) => ({
      index: index + 1,
      label: selectionLabel(selection),
      path: selection.path,
      ...(selection.start === undefined ? {} : { start: selection.start }),
      ...(selection.end === undefined ? {} : { end: selection.end }),
    })),
    skills: { available: [...view.skills], selected: [...state.selectedSkills] },
    nextTurn: state.nextTurn,
    openTurns: state.openTurns.map((turn) => ({ ...turn })),
    ...(state.activeTurnId === undefined ? {} : { activeTurnId: state.activeTurnId }),
    ...(state.projection
      ? {
          projection: {
            included: [...state.projection.included],
            omitted: [...state.projection.omitted],
            estimatedTokens: state.projection.estimatedTokens,
            warnings: [...state.projection.warnings],
          },
        }
      : {}),
    ...(response
      ? {
          response: {
            turnId: response.turnId,
            status: response.status,
            summary: response.summary,
            ...(response.message === undefined ? {} : { message: response.message }),
            actions: response.actions,
            resolvedStale: view.resolvedStale,
          },
        }
      : {}),
    ...(state.patchReview ? { patchReview: state.patchReview } : {}),
    // The diff body itself is fetched from /api/session/patch; only the marker rides here.
    ...(state.activePatch === undefined ? {} : { patchRev: view.patchRev }),
    asks: state.askLedger.map((entry) => ({ ...entry })),
    compactions: state.compactions.map((compaction) => ({
      throughTurnId: compaction.throughTurnId,
      sourceTurnId: compaction.sourceTurnId,
      sha256: compaction.sha256,
    })),
    handoffArmed: state.handoff?.armed === true,
    ...(state.continuation ? { continuation: { turnId: state.continuation.turnId } } : {}),
    ...(state.lastRejection
      ? {
          rejection: {
            ...(state.lastRejection.turnId ? { turnId: state.lastRejection.turnId } : {}),
            at: state.lastRejection.at,
            envelope: {
              ...state.lastRejection.envelope,
              errors: state.lastRejection.envelope.errors.map((error) => ({
                ...error,
                suggestions: [...error.suggestions],
              })),
              openTurns: state.lastRejection.envelope.openTurns.map((turn) => ({ ...turn })),
            },
          },
        }
      : {}),
  };
}
