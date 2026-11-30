# Agent Guide

Webilot is a local-first TypeScript application: one engine, one client-facing app layer, one loopback host that owns every session, and one chat UI rendered in the browser and in VS Code. Treat the browser chat as untrusted transport and the local harness as the authority for repository context, session identity, validation, persistence, and side effects.

## Required Invariants

- Preserve the strict `webilot/1` request and response schemas and reject unknown fields.
- Bind every response to exactly one open turn — the one its `turnId` names, or the only open turn when it names none — require any session ID or request digest it carries to agree (a digest may be abbreviated to eight or more hex characters), and judge it against that turn's own persisted request.
- Persist raw inbound text before parsing, repair, or turn binding is attempted, even when nothing binds.
- Keep transport repair conservative, lexical, enumerated, and auditable.
- Never complete truncated JSON or invent content. Identity fields a response omits are taken from the turn it bound to; a model-written diff is relocated by its own text, never rewritten.
- Budget context as whole items. Do not truncate skills, source excerpts, envelopes, or a handoff.
- Selection records what the model was shown. `allowedPaths` is every path the current chat has been sent as source — this request's selections plus the chat's earlier ones, whose bytes are not resent — and a handoff starts a chat with none. A change to an unselected path is allowed but must be flagged as unselected in review; Git metadata, ignored, generated, symlinked, non-text, and out-of-root paths are refused. Instruction and evidence items never count as selection. A file the operator attaches from outside the repository is not refused: it packs as a read-only `reference:` evidence item and authorizes nothing.
- Never apply a model-written coordinate. Apply every change action (`edit`, `write`, `delete`, `patch`) in order to an in-memory copy, render the one diff yourself, and validate it against path and file-count policy and with `git apply --check` before activation. Record every non-exact match; report introduced whitespace rather than refusing it.
- Keep suggested commands inert. Never execute them automatically.
- Require an explicit operator action to apply a patch.
- Require a per-invocation, non-persistable operator approval of an exact argument vector before running any command, and invalidate the patch review afterwards.
- Allocate a turn only when a request is built. Re-copying an open request must allocate nothing.
- Preserve retryability of every open turn after a rejected response and never advance the turn merely because a candidate was received.
- Refuse at the boundary that refused, with an enumerated code, the locally derived facts, and a suggestion only where one is derivable from what the harness already holds. Never rebuild a stage or a cause by matching prose, and never let a suggestion authorize anything.
- Resolve model-initiated asks locally; never guess a path, never expand a glob into a selection, and never search by regular expression. A build lapses every still-pending ask and a later turn's reply supersedes older ones; neither may be granted. Report refusals and lapses to the model once, never as a standing prohibition, and never advise an ask the bound turn would refuse as a duplicate.
- Keep the task as the standing goal. Operator text typed after a task exists is that turn's `operator:` instruction and must not overwrite the task.
- Change nothing on an unconfirmed gesture, and refuse a confirmed send or apply whose request digest or patch differs from what the confirmation showed.
- Do not restore, reset, or stash an operator's dirty worktree.
- Only the host process (or a programmatic CLI run) opens engines and holds session locks; clients attach to the host and never lock.
- Keep session storage out of the repository. Sessions live under `${WEBILOT_HOME:-~/.webilot}/projects/<slug>/sessions/`, the slug is a readable name rather than an identity, and a session belongs to a repository only when its own persisted `repositoryRoot` says so.
- Offering stale-lock recovery is allowed; stealing a lock is not. An unlock must refuse a lock the acting process holds, must alter nothing but the lock, and must report what is actually known about the owner without turning an unanswerable liveness question into reassurance.

## Dependency Boundaries

- `domain` defines schemas and state types and performs no I/O.
- `core` owns deterministic context assembly, budgeting, protocol parsing, patch policy, and orchestration through ports.
- `infra` implements filesystem, Git, clipboard, process, and editor adapters.
- `app` owns one `ChatService` per repository (engine, session lock, serialized commands, the `ChatState` projection) and the client contract; gestures that disclose or mutate return a `confirm` before acting.
- `host` serves `app` over loopback HTTP and SSE to every client; it imports no policy module and re-derives no protocol decision.
- `ui` is the one dependency-free chat bundle; it imports only `@webilot/app/contract` types and renders model text as text.
- `cli` starts or attaches the host, or builds a request programmatically.
- `extensions/visual-studio-code` is a host client: no engine, no session, no lock.

Keep dependency direction inward. Browser automation is outside the version 1 boundary and must not weaken framing, validation, identity binding, evidence retention, or patch policy if added later.

## Repository Skills And Context

Repository-local skills live at `.github/skills/<name>/SKILL.md`. Resolve names case-insensitively to canonical directory names and reject duplicates. Selected skills are loaded afresh when a request is built and packed as priority-100 instruction context. A skill path is not patch-authorized unless it is also selected independently as source context.

Preserve source line ranges exactly, including open-ended ranges. Context reaching EOF must retain whether the source had a final newline because unified-diff matching distinguishes the two cases.

## Durable Evidence

Write raw response candidates to `inbox/`, under a name derived from their own bytes and the clock, and append a receipt event, before attempting frame decoding, repair, JSON parsing, schema validation, turn binding, policy validation, or Git validation. A candidate that binds to no open turn must still leave both. Keep `events.jsonl` append-only and replace the `state.json` projection atomically. A failed candidate must not replace the accepted active response.

Do not silently migrate away information from legacy session projections. Missing fields introduced by newer versions should load with documented safe defaults.

## Command Execution

Webilot does not sandbox. There is no container, no seccomp profile, and no network isolation, so an approved command runs with the operator's own privileges and can read the whole repository. Say that plainly wherever it is offered rather than implying a boundary that does not exist. Execution stays off unless the operator enables it, the allowlist lives in the user configuration directory and never in the repository, and the allowlist decides only what may be offered — never what runs.

## Development

Use Node.js 22 or newer. Run the narrowest relevant tests first, followed by the complete checks appropriate to the change:

```sh
npm run typecheck
npm test
npm run build
```

Protocol, transport, patch-policy, session-shape, or operator-workflow changes require corresponding updates to focused behavioral tests and to [docs/SPEC.md](docs/SPEC.md). Keep [docs/PROTOCOL.md](docs/PROTOCOL.md) as the canonical wire reference and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) as the dependency-boundary reference.
