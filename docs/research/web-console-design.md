# Webilot: Web UI, Turn Model, and Protocol Extension — Reconciled Design Brief

Everything below is adjudicated against the source. Where a lane's claim failed verification I say so and give the correct fact.

---

## Verdict on each lane

**turn-lifecycle — adopt ~70%, reject the centerpiece allocation rule.** Its diagnosis is correct and is the strongest work of the four: `buildRequest` unconditionally allocates and commits a turn (`packages/core/src/engine.ts:162,196-197,207-214`) with no non-allocating way to obtain request bytes; `change()` unconditionally deletes `activeRequest` (`engine.ts:65-72`) so any edit destroys an outstanding binding; `receive()` throws before writing any artifact when `activeRequest` is absent (`engine.ts:218-219` precedes the raw write at `:221`), violating `docs/SPEC.md:231`; `switchSession` releases before acquiring (`engine.ts:49-55`) and never restores; `copySession` drops all history (`packages/infra/src/session-store.ts:34-59` copies only task/criteria/template/selections/skills, sets `nextTurn:1` at `:48` and `lastEventHash: ZERO` at `:49`); `continuation` survives `change()` forever with no clear command (`engine.ts:65-71` vs `packages/domain/src/session.ts:48`). Adopt the open-turn set, `copyRequest`, `discardTurn`, `labelTurn`, raw-before-binding, the acquire-before-release fix, the handoff-as-instruction-item argument, and the "instruction kind is structurally incapable of authorizing a path" reasoning (`engine.ts:141-146,177-185`). **Reject the content-digest dedup rule (their "design a folded into b").** It is unnecessary once `copyRequest` exists — nobody rebuilds identically when re-copying is one call — and it costs a second digest concept, a `repository.dirty` instability they themselves document (`engine.ts:171`), and it breaks `test/authorization.test.ts:223-235`, which builds twice with no intervening change and asserts `9999` then `10000`. I verified that test; it survives untouched under my design. Also reject `authorizationDrift` as a stored `PatchReview` field — compute and render it, don't persist it.

**protocol-extensions — adopt ~60%, reject its turn verdict and half its schema surface.** Correct and decisive on the version question (webilot/1 survives; the harness is the sole producer of requests and sole validator of responses, so widening a producer-owned enum and adding union members breaks no peer). Correct that `request_context`'s `path` field is a dead-end overloading two grammars — verified: nothing consumes `request_context` outside the schema and `test/protocol.test.ts:32`, which fixture-writes `path: "a.ts:1-2"`, exactly the colon ambiguity `docs/SPEC.md:139` warns about. Correct that `maxOutputTokens` (default 4000, `engine.ts:36`; enforced over the whole repaired candidate at `:250-251`) will reject compaction responses. Correct that `docs/SPEC.md:309` already spends the word "compaction" on evidence-log compaction and declares it out of scope. Correct that `forbiddenActions` is hardcoded (`engine.ts:187`). **Reject its claim that turn drift is "a UI/mental-model problem, not a protocol one" needing "zero counter surgery"** — the operator never types a turn number, true, but the harness silently orphans one on every rebuild and on every `change()`, which is mechanical. **Reject the `outline` ask** (the file picker already lists files; `search` covers the rest). **Reject `scope`/`decisions`/`openQuestions` on the compaction action** — structured prose the harness never reads. **Reject four new context kinds**; one (`evidence`) suffices. **Reject `.webilot/commands.json`** — a repo-controlled allowlist means cloning a hostile repo pre-loads its allowlist; the server lane's counter-proposal (user config dir) is right and I take it.

**server-architecture — adopt ~85%, one factual correction.** The strongest engineering lane. `SessionStore` has exactly one `lockPath` (`session-store.ts:10,74,88-93`) and `create()` re-acquires unconditionally at `:53`, so a held lock leaks — verified. `list()` swallows load failures at `:26-30` with `verify=false` at `:27` — verified. `createWebilot` always creates (`packages/infra/src/webilot.ts:19` → `engine.ts:41-43`) so every server restart litters a session — verified. No port reads `events.jsonl` (`packages/core/src/ports.ts:29-40`) though `verify()` already parses and hash-checks it (`session-store.ts:133-157`). The disclosure gate is private to the TUI (`packages/tui/src/app.ts:14-21`, used only at `:125-133`). Adopt node:http + hand-rolled router, SSE over WebSocket, loopback + Host/Origin/Sec-Fetch/content-type/bearer-in-fragment, browser-owns-clipboard, unbundled tsc-emitted ESM, the rev-guard convention, and all eight cross-lane engine/infra additions. **Correction: their `packages/web/tsconfig.json` is illegal.** `composite: true` with `declaration: false` fails `TS6304: Composite projects may not disable declaration emit` — I ran it against the repo's own TypeScript 5.9.3. The corrected config is in the Package plan (non-composite, built by its own `tsc -p`). Their line citations for `tsconfig.json` are also off by a few (`types:["node"]` is line 20, `include` is line 22, not 26/27); substance unaffected. Reject their `reviewDigest` apply gate as over-engineering — the engine's fingerprint comparison (`engine.ts:337-339`) is the real guarantee and a second digest of what the UI rendered proves nothing about what a human read.

**frontend-architecture — total loss, no salvage.** Returned literal placeholders (`claim: "test"`, `title: "t"`, `detail: "d"`, `risks: ["r"]`). The UI plan below is mine.

---

## Conflicts resolved

**1. Is turn drift a protocol problem or a UI problem?** turn-lifecycle says mechanical, protocol-extensions says mental-model. **turn-lifecycle is right.** Evidence: `engine.ts:207` increments unconditionally inside `buildRequest`; `:197` overwrites the single `activeRequest` slot; `:253-258` binds strictly to it; `packages/domain/src/session.ts:43` has one slot. Rebuilding to re-copy therefore makes chat A's eventual reply permanently unbindable, and `engine.ts:66` makes any `/task` edit do the same. protocol-extensions' `chatEpoch` idea is still adopted — it is a good local affordance layered on top of a real mechanical fix, not a substitute for one.

**2. Content-digest dedup as the allocation rule.** turn-lifecycle proposes it; nobody else. **Rejected.** Verified `test/authorization.test.ts:223-235` calls `buildRequest()` twice with nothing between and asserts `9999`/`10000`; dedup breaks it, and turn-lifecycle's own remedy is to edit the test. With `copyRequest(turnId)` in place there is no motivating scenario left. Cost/benefit: one new digest concept + `repository.dirty` instability (`engine.ts:171`, fed by `git status --porcelain` at `packages/infra/src/git-repository.ts:30`) + a rewritten test, for zero capability.

**3. How many new context `kind` values?** protocol-extensions wants four (`instruction | source | evidence | digest`); turn-lifecycle wants zero (ride `instruction`, like skills and continuation do at `engine.ts:132-139` and `packages/infra/src/file-context.ts:99`). **Split the difference: exactly one new kind, `evidence`.** Zero is tempting but protocol-extensions is right that the packer needs to distinguish "omitting this is a warning" (`engine.ts:161`) from "omitting this is a build failure" (`:156-160`), and expressing that by label prefix would re-parse a label for a policy decision — the pattern `docs/SPEC.md:139` forbids. Four kinds is redundant: `digest` and `evidence` differ only in required-ness, which I express as a **core-local `requiredIds: Set<string>` computed during `buildRequest`, never a wire field.** Authorization is unaffected either way: `allowedPaths` filters `kind === "source"` at `engine.ts:178` and throws on unmapped items at `:182`.

**4. Compaction: template-only, or a dedicated action?** turn-lifecycle says a `compact` template + an ordinary `note` (zero protocol change); protocol-extensions says a dedicated action or the harness must sniff prose. **protocol-extensions wins, but narrowly and on a different argument than they made.** Their "sniffing prose" claim is wrong — the harness knows `state.template === "compact"` as local fact, no sniffing needed. The real justification is `coveredTurns`: a model-claimed range that the harness validates against the turn-history items it actually packed. That is genuine evidence integrity (it catches a model confidently summarizing turns that fell off the budget) and cannot be expressed in a `note`. Two fields only.

**5. Handoff vs session digest vs porting — three features or one?** turn-lifecycle's "handoff" is locally derived from `events.jsonl` + `turns/*`; protocol-extensions' "digest" is model-authored. **They are one item.** Ship a single generated `evidence` item labeled `handoff:<sid8>@<throughTurn>` whose body is the locally-derived turn ledger *plus* the most recent model-authored compaction, quoted and attributed by source turn and sha256. One generator, one budget slot, one thing for the operator to inspect. Goal 10 and goal 11 collapse into one feature.

**6. Handoff priority and required-ness.** turn-lifecycle says 95 and warn-on-omit; protocol-extensions says 99 and fail-on-omit. **Priority 95, required-when-armed.** 95 sits below skills/continuation (both 100, `file-context.ts:99` and `engine.ts:137`) and above source (90, `file-context.ts:38`). Required-when-armed is right because silently porting a chat with no memory is exactly the failure being fixed. protocol-extensions' own risk note (a digest that grows past budget bricks the session) is answered by the detail-level ladder shrinking the item *before* the packer sees it — the packer still includes or omits whole, so `packages/core/src/budget.ts:16-21` is untouched.

**7. Repo-scoped vs user-scoped command allowlist.** protocol-extensions wants `.webilot/commands.json`; server-architecture flags it as a hostile-repo vector. **server-architecture wins.** The allowlist lives at `${XDG_CONFIG_HOME:-~/.config}/webilot/commands.json`, keyed by repository root. Not shareable with a team; that is the correct trade for a file that gates process execution.

**8. Command execution at all, in v1?** protocol-extensions ships it behind a flag; server-architecture warns it converts the server into local RCE. **Both, staged.** The *ask* (`request_command`) ships fully in v1 with zero execution surface: the UI renders the argv, offers copy-argv, and offers a paste-output box that attaches stdout/stderr as an `evidence` item. Execution ships in the same package behind `--allow-commands` + user-config allowlist + per-invocation approval, default off. This delivers user goal 7 ("let models ASK for commands") without making the allowlist load-bearing.

**9. `webilot/1` or a version bump?** Only protocol-extensions addressed it. **webilot/1 survives.** Every change is (a) an added member of a producer-owned enum, (b) an added member of the response `actions` discriminated union, (c) a strictly-more-permissive `superRefine`, or (d) a widened item accepted as a union with the legacy shape retained. Nothing touches identity fields, RFC 8785 canonicalization, digest computation, `decodeFrame` (`packages/core/src/transport.ts:6`), or `repairTransport` (`:11-35`). Caveat both lanes half-noticed: `extensions/visual-studio-code` bundles its own compiled zod via esbuild (`extensions/visual-studio-code/package.json:79`), so a schema change is a **rebuild requirement**, not a compat break — `out/` is gitignored (`.gitignore`).

**10. `switchSession` lock ordering.** turn-lifecycle and server-architecture found it independently and agree. **Confirmed:** `engine.ts:51` releases, `:52` acquires, and on the throw at `session-store.ts:83-85` `this.state` was never reassigned at `:53` while `lockPath` was already deleted at `:89-92`. Every later `commit` (`:161-180`) writes an unlocked session, breaking `docs/SPEC.md:311`. Additionally `create()` calls `acquire` at `:53` without releasing, so `open()` twice on one Engine leaks a lock directory nobody owns.

**11. `packages/web` tsconfig.** server-architecture's config is wrong; verified `TS6304` with the repo's TypeScript 5.9.3. Correct answer below, also verified: non-composite, `lib: ["ES2022","DOM","DOM.Iterable"]`, `types: []`, `module/moduleResolution: NodeNext`. NodeNext is a *feature* here — it errors `TS2835` on a relative import missing `.js`, which is exactly the discipline a bundler-free browser package needs. Verified emit is byte-clean browser ESM.

**12. `acceptanceCriteria` setter.** All three lanes flagged the same hack independently. **Confirmed:** `packages/tui/src/app.ts:66-72` and `packages/cli/src/bin.ts:121-124` both assign `engine.state.acceptanceCriteria` directly then call `setTask(state.task)` to force a commit, producing a `task_changed` event (`engine.ts:75`) for a change that was not a task change — a direct conflict with `docs/SPEC.md:112-114`.

---

## Spec delta

**`webilot/1` survives. No version bump.**

### docs/SPEC.md

**§2 Conformance (line 20)** — replace `exact active-turn binding by session ID, turn ID, and request digest` with:

> exact binding of every response to one of the session's open turns by session ID, turn ID, and request digest;

**§2 (line 30)** — replace `a fresh protocol session for every process invocation` with:

> no implicit session resumption; a session is created or resumed only by an explicit operator action or an explicit named flag.

**§2 — add three bullets:**

> - re-copying an open request MUST NOT allocate a turn;
> - raw inbound evidence MUST be persisted before turn binding is attempted;
> - no local command execution without a per-invocation, non-persistable operator approval of an exact argument vector.

**§4 (line 76)** — `Startup MUST inspect the repository and create a fresh durable session.` becomes:

> Startup MUST inspect the repository. An interactive or programmatic invocation MUST create a fresh durable session unless `--resume <name-or-id>` explicitly names an existing one. A long-lived adapter MAY defer session creation until an explicit operator action, and MUST NOT create a session merely by starting.

**§5.1 (line 84-96)** — extend the state inventory with: `openTurns` (built, unanswered, undiscarded turns, each carrying turn ID, request digest, build time, attempt count, and an optional operator destination label); `activeTurnId`; the ask ledger; recorded compactions; handoff arming; and local chat-epoch metadata. Add:

> `openTurns` MUST be bounded by a configured cap. Exceeding it MUST evict the oldest open turn with an explicit `turn_expired` event and an operator-visible warning; it MUST NOT evict silently. A turn identifier consumed by an open, discarded, or expired turn MUST NOT be reused.
>
> `openTurns`, the ask ledger, recorded compactions, and chat-epoch metadata MUST survive task, criteria, template, selection, and skill changes. Only the packing projection and the accepted response, patch, and patch review are invalidated by such a change.
>
> `activeRequest` names the request that authorized the currently accepted response and patch. It is not the outstanding request; outstanding requests are enumerated by `openTurns`.
>
> Chat-epoch metadata is local operator affordance. It MUST NOT enter a protocol envelope, for the same reason a local session name MUST NOT.

**§5.1 (line 100)** — after the copy paragraph add:

> Copying a session discards history by design and is not the mechanism for continuing work in a new web chat. Continuing in a new chat MUST retain the same session identity and MUST use a handoff context item.

**§5.2 (line 104)** — `Supported kinds include instruction and source context.` becomes:

> Supported kinds are instruction, source, and evidence. Only source items MAY contribute to `constraints.allowedPaths`; instruction and evidence items MUST NOT authorize any path.
>
> An implementation MAY designate specific generated items as required for a build. Required-ness is a local build property and MUST NOT appear as an envelope field. If a required item does not fit the budget, request construction MUST fail with an operator-visible list; it MUST NOT proceed with a partial or absent item.

**§5.3 (line 112)** — add to the recoverable event categories: request re-copy and outbound disclosure; turn discard, expiry, and labelling; candidate receipt prior to binding; ask resolution, grant, and refusal; command approval and execution; compaction acceptance; handoff inclusion; chat port; criteria change.

**§6.1 (line 122)** — replace the second sentence with:

> Every response MUST exactly repeat one open turn's `sessionId`, `turnId`, and `requestDigest`. A response matching no open turn MUST be rejected without changing any open turn, and the rejection diagnostic MUST enumerate the open turn identifiers.
>
> Binding to an open turn that is not the newest is permitted and MUST be reported as a stale resolution. Every subsequent policy decision for that response — output-token ceiling, allowed paths, file count — MUST be evaluated against that turn's own persisted request, never the newest.

**§6.3 (line 155)** — replace the `request_context` bullet and add two:

> - `request_context`, containing no more than five typed asks. A `file` ask names a path and an optional line range. A `search` ask names a fixed string and an optional scope glob. The legacy untyped `{path, reason}` form remains accepted and MUST be normalized on receipt so previously persisted artifacts remain re-parseable;
> - `request_command`, containing an argument vector and a purpose. It carries no execution authority;
> - `compaction`, containing a durable session digest and the turn identifiers it claims to cover.

**§6.3 (line 159)** — `A needs_context response MUST include a request_context action.` becomes:

> A `needs_context` response MUST include a `request_context` or a `request_command` action.

**New §6.4 Model-Initiated Asks:**

> Ask identifiers are assigned by the harness from the accepted envelope's own ordering. A model-supplied identifier MUST be ignored.
>
> Asks MUST be resolved locally at receipt, before the operator is offered a decision. Resolution MUST produce a locally derived display string, a locally computed token estimate for `file` asks, and a typed refusal for anything unresolvable. An unresolvable ask MUST become a typed refusal; the harness MUST NOT guess a path.
>
> A glob MUST NOT appear as a `file` ask path and MUST NOT expand into selections. A glob MAY appear as a `search` scope, because a search returns coordinates rather than content.
>
> Search MUST be fixed-string, never regular-expression: a model-supplied pattern is an unreviewable disclosure filter and an unbounded-backtracking hazard. Results MUST be path, line, and a byte-capped excerpt.
>
> Granting a `file` ask MUST proceed through ordinary source selection, so authorization continues to derive only from selected source context. Approving one ask MUST NOT discard the response holding the others; an ask naming an already-selected item MUST resolve as a duplicate rather than an error.
>
> Refusals MUST be carried forward for the life of the session as an evidence item so the model does not re-request them; grants MUST NOT be carried beyond the turn that supplied them.

**New §6.5 Command Asks:**

> Webilot provides no sandbox, no container, and no network isolation. Any approved command runs with the operator's own privileges in the repository root and can read the entire repository. The allowlist is the only control. This MUST be stated to the operator.
>
> A command ask MUST carry an argument vector, never a shell string. The harness MUST NOT tokenize a string into an argument vector for execution.
>
> Command execution is disabled by default. When enabled it MUST: pass the vector to a process without shell interpretation; reject an `argv[0]` containing a path separator or `..`, or an absolute path; construct rather than inherit the environment; pin the working directory to the inspected repository root; cap each captured stream by bytes and the whole invocation by wall time; and require a fresh explicit operator approval for every invocation, including a byte-identical repeat. An approval MUST NOT be persisted or reused.
>
> The allowlist MUST live outside the repository, because a repository-controlled allowlist is chosen by whoever wrote the repository.
>
> Executing a command MUST invalidate any pending patch review, because validation commands routinely write files and the apply-time fingerprint guarantee of §15 would otherwise degrade to "unchanged since the last time we happened to look".
>
> Command output MAY be truncated at capture with an explicit sentinel recording the truncation. This is a process-capture fact and MUST NOT be confused with budget packing, which never truncates an item.
>
> `suggest_command` remains inert in all configurations and MUST NOT become executable.

**New §6.6 Handoff And Compaction:**

> A handoff is one generated evidence context item that carries prior-session memory into a new web chat within the same session. Its content MUST derive only from persisted events and turn artifacts, plus model-authored compaction text quoted and attributed to its source turn and content digest. It MUST NOT contain unified-diff content. It MUST NOT authorize a path.
>
> When the budget cannot accommodate the handoff at full detail, the generator MUST emit a coarser but complete rendering. It MUST NOT emit a cut item.
>
> A compaction is an ordinary turn built from a dedicated template whose `allowedPaths` is empty. The response's claimed `coveredTurns` MUST be validated against the turn-history items the harness actually packed; a claim naming an unsupplied turn MUST reject the response. Compaction text is stored quoted and attributed and MUST NOT be treated as authorizing anything.
>
> Including a handoff is an outbound disclosure of prior task text, notes, and paths to a chat that never saw them. The disclosure warning of §16 MUST state that this is a re-disclosure to a different conversation.

**§7 (line 169)** — replace with:

> Changing task, criteria, template, source selection, or skill selection after a request is built MUST invalidate the previous packing projection and the accepted response, patch, and patch review. It MUST NOT discard open turns. Building, rather than merely receiving, allocates the next turn. Re-copying an already-built request MUST NOT allocate a turn.
>
> Changing the task MUST clear any carried continuation, because a continuation written for an abandoned task would otherwise ride into an unrelated request.

**§10 (line 209)** — after the source-omission sentence insert:

> If a required generated item — a handoff or a compaction digest — does not fit, request construction MUST fail for the same reason and with the same visibility.

Publish the priority table: skill and continuation 100; handoff 95; source 90; ask ledger and command evidence 80.

**§11 (line 213-226)** — insert between steps 5 and 6:

> 5a. Generate required items (handoff when armed, ask ledger when non-empty) and mark them required for this build.

And after step 9 add:

> Re-copying a persisted open request MUST NOT execute this procedure. It MUST read the persisted artifact, recompute its canonical digest, and refuse to offer bytes whose recomputed digest does not equal the recorded one.

**§12.1 (line 229-233)** — replace both paragraphs:

> Inbound text MUST be saved verbatim under a binding-independent name derived from its own content digest and receipt time, and a receipt event MUST be appended, before any decoding, repair, JSON parse, validation, turn binding, or normalization is attempted. This MUST happen even when no turn can be identified, so a candidate arriving against no open turn still leaves evidence.
>
> On acceptance the raw candidate MUST additionally be recorded under the resolved turn's artifact name. Every attempt retains its own raw bytes; a retry MUST NOT erase an earlier attempt's evidence.

**§12.4 (line 258-272)** — step 6 becomes `Bind session, turn, and request digest to exactly one open turn`; insert `6a. Load that turn's persisted request and evaluate every subsequent constraint against it`; insert after step 7: `7a. Resolve context and command asks locally and record dispositions; 7b. Validate any compaction action's coveredTurns against the turn history actually supplied.` Add to the atomicity paragraph:

> A failure MUST leave every open turn retryable with its own identity, and MUST NOT advance the turn counter.

**§14 (line 295-305)** — add `inbox/<iso8601>_<sha8>.raw.txt`, `turns/NNNN_compaction.json`, `turns/NNNN_command_<n>.json|.stdout.txt|.stderr.txt`. **Line 309** — change `active-session compaction is outside version 1` to `active-session **evidence-log** compaction is outside version 1`, resolving the term collision with §6.6.

**§14 (line 311)** — add:

> A lock MUST be acquired for a target session before the lock on a current session is released, so a failed resume cannot leave a process writing to an unlocked session. Session creation MUST NOT acquire a second lock while one is held.

**§17 (line 339)** — replace:

> A session MAY have several open turns. A rejected response consumes none of them. A newly built request adds an open turn and does not invalidate the others. Accepting a response resolves exactly one open turn and leaves the rest open.

**§18 (line 345)** — add: open-turn listing, labelling and discard; request re-copy; continuation clearing; handoff arming and preview; compaction; ask grant and denial; command-output attachment.

**§18.2 (line 353)** — add: `/receive` MUST report which turn bound and whether that resolution was stale.

**§21 (line 373-388)** — add: re-copy does not allocate a turn; a stale open turn resolves against its own constraints; an unbound candidate still leaves an inbox artifact and an event; a discarded turn's reply is rejected; legacy untyped ask normalization; refusal-ledger carry-forward; glob rejection as a `file` ask path; `coveredTurns` rejection naming an unsupplied turn; build failure when a required handoff does not fit; command policy rejection of shell metacharacters, absolute and relative program paths, and non-allowlisted programs; approval is never persisted; execution invalidates the patch review.

**§23 (line 422)** — remove `concurrent active turns`, keep `concurrent writers in one session`. Add non-goals: process sandboxing; network isolation; persisted command approvals; model-chosen program paths; regular-expression search; multiple simultaneous digests.

### docs/PROTOCOL.md

**Header (line 3)** — add: *The action set is additive within `webilot/1`; a newer harness accepts strictly more and produces requests a prior harness still validates.*

**Request section (after line 11)** — document the three kinds and the reserved generated labels alongside the existing `skill:<name>` and `continuation:<turnId>`: `handoff:<sessionId8>@<turnId>`, `asks:<turnId>`, `command:<askId>`, `history:<turnId>`. Restate that only `source` items appear in `constraints.allowedPaths` (already asserted at line 55).

**Action list (line 92-97)** — becomes:

- `patch`: one complete standard unified diff;
- `request_context`: up to five typed asks (`file` or `search`) with reasons;
- `request_command`: an argument vector the operator may run for its output; never self-executing;
- `compaction`: a durable session digest with the turns it claims to cover;
- `suggest_command`: an inert validation suggestion;
- `note`: a concise finding.

**Line 99** — `needs_context` requires `request_context` **or** `request_command`.

**Line 101** — add: *A response may answer any turn the harness still lists as open, not only the newest. The harness names the open turns in its rejection diagnostic when nothing matches.*

**Three new examples**, each inside the exact single fence (`transport.ts:6` anchors `^\s*```json` … ```` ```[ \t\r\n]*$ ````):

```json
{ "type": "request_context", "requests": [
  { "ask": "file", "path": "src/review.ts", "start": 40, "end": 120, "reason": "approval handler body" },
  { "ask": "search", "query": "resolveApproval", "scope": "src/**", "reason": "locate the definition" }
]}
```
```json
{ "type": "request_command", "argv": ["npm", "test", "--", "review.test.ts"],
  "purpose": "Confirm the approval navigation assertion currently fails.", "expect": "both" }
```
```json
{ "type": "compaction",
  "digest": "The session is refactoring approval navigation. Decided: keep the reducer pure...",
  "coveredTurns": ["0004", "0005", "0006"] }
```

**New sections** mirroring SPEC §6.4/§6.5/§6.6, each ≤15 lines. **Safety Policy (line 120-122)** — add: *`request_command` never executes automatically, never from a stored approval, and running one invalidates any pending patch review.* **Deprecation note** — the untyped `{path, reason}` ask is accepted and normalized on receipt and is no longer taught by any template.

### docs/ARCHITECTURE.md / AGENTS.md

`docs/ARCHITECTURE.md:64,68,80` and `AGENTS.md:8,17` restate single-active-turn and the copy semantics; update all five in the same change. `docs/SPEC.md:11` instructs an implementer to preserve the strictest reading on conflict, so a missed line silently reverts the fix in any reimplementation. Add to `AGENTS.md` invariants: *Re-copying an open request must not allocate a turn. Raw inbound text is persisted before turn binding is attempted. Command execution requires a per-invocation, non-persistable operator approval of an exact argv.*

---

## Protocol surface

All in `packages/domain/src/protocol.ts`, reusing the existing `strict` helper (`:3`). zod 3.25.76 is already installed.

```ts
// --- CHANGED: context item kind widened. Request-side only; producer-owned.
export const contextItemSchema = strict({
  id: z.string().min(1),
  kind: z.enum(["instruction", "source", "evidence"]),   // + "evidence"
  label: z.string().min(1),
  content: z.string(),
  priority: z.number().int(),
  estimatedTokens: z.number().int().nonnegative(),
});
// requestSchema is otherwise UNCHANGED. No new top-level fields. No .default() anywhere:
// exactOptionalPropertyTypes (tsconfig.json:15) means a zod default makes the parsed object
// differ from the bytes persisted as NNNN_response.json (engine.ts:284-288).

// --- CHANGED: typed asks, legacy shape retained as a union member.
const askFile = strict({
  ask: z.literal("file"),
  path: z.string().min(1),
  start: z.number().int().positive().optional(),
  end: z.number().int().positive().nullable().optional(),
  reason: z.string().min(1).max(280),
});
const askSearch = strict({
  ask: z.literal("search"),
  query: z.string().min(1).max(200),
  scope: z.string().min(1).max(120).optional(),
  reason: z.string().min(1).max(280),
});
const legacyAsk = strict({ path: z.string().min(1), reason: z.string().min(1) }); // deprecated
const contextAsk = z.union([z.discriminatedUnion("ask", [askFile, askSearch]), legacyAsk]);
const requestContextAction = strict({
  type: z.literal("request_context"),
  requests: z.array(contextAsk).min(1).max(5),
});

// --- NEW: command ask. argv, never a string.
const requestCommandAction = strict({
  type: z.literal("request_command"),
  argv: z.array(z.string().min(1)).min(1).max(24),
  purpose: z.string().min(1).max(280),
  expect: z.enum(["stdout", "stderr", "both", "exit_code"]),
});

// --- NEW: compaction. Two payload fields; coveredTurns is validated locally.
const compactionAction = strict({
  type: z.literal("compaction"),
  digest: z.string().min(1).max(20000),
  coveredTurns: z.array(z.string().regex(/^(?:\d{4}|\d{5,})$/)).min(1).max(200),
});

// --- UNCHANGED: patchAction, commandAction (suggest_command), noteAction.
export const actionSchema = z.discriminatedUnion("type", [
  patchAction, requestContextAction, requestCommandAction,
  compactionAction, commandAction, noteAction,
]);

// --- CHANGED: one relaxed refinement. Status enum UNCHANGED.
// responseSchema.superRefine, replacing protocol.ts:64-68:
if (value.status === "needs_context" &&
    !value.actions.some((a) => a.type === "request_context" || a.type === "request_command"))
  ctx.addIssue({ code: z.ZodIssueCode.custom,
    message: "needs_context requires request_context or request_command" });
// The partial/continuation refinements at :69-75 are unchanged.
```

Byte caps on `reason`, `purpose`, `query`, `scope`, and `digest` exist because these strings are rendered to a human as decision material; an uncapped model-authored string aimed at the operator is an unbounded injection surface.

Session types, `packages/domain/src/session.ts`:

```ts
export type TemplateId = "implement" | "investigate" | "repair-patch" | "review" | "compact";

export interface OpenTurn {
  turnId: string;
  requestDigest: string;
  builtAt: string;
  attempts: number;          // display only; the evidence is events.jsonl
  destination?: string;      // operator label: "chat B"
}
export type Refusal =
  | "declined" | "not_found" | "unsafe_path" | "too_large"
  | "budget" | "duplicate" | "not_allowlisted";
export interface AskEntry {
  id: string;                // "<turnId>.<actionIndex>.<askIndex>", harness-assigned
  turnId: string;
  kind: "file" | "search" | "command";
  display: string;           // locally derived, never the model's string
  reason: string;            // model text, rendered as untrusted
  status: "pending" | "granted" | "refused" | "answered";
  refusal?: Refusal;
}
export interface Compaction {
  throughTurnId: string; sourceTurnId: string; sha256: string; text: string;
}
export interface SessionState {
  // ...all existing fields unchanged, including activeRequest (semantics redefined)...
  openTurns: OpenTurn[];
  activeTurnId?: string;
  askLedger: AskEntry[];
  compactions: Compaction[];
  handoff?: { armed: true; throughTurnId?: string };
  chatEpoch: number;         // local only, never on the wire
  epochStartTurn: string;
}
```

Legacy load (`session-store.ts:115-118` pattern, one branch each): `openTurns` absent → derive a one-element array from `activeRequest` if present, else `[]`; `askLedger`/`compactions` absent → `[]`; `chatEpoch` absent → `1`; `epochStartTurn` absent → `"0001"`. Present but not an array/number → `throw new Error("Malformed session projection")`.

---

## Turn model

### States (per turn)

```
                    buildRequest()
                          │  allocate turnId = nextTurn; nextTurn++
                          ▼
        ┌──────────────  OPEN  ──────────────┐
        │                 │ │                │
copyRequest(id)           │ │           discardTurn(id)
(no state change,         │ │                │
 emits disclosure)        │ │                ▼
        └─────────────────┘ │            DISCARDED  (id never reused)
                            │
        cap exceeded on next build
                            │
                            ▼
                        EXPIRED  (id never reused, loud event)
                            
        receive(raw) binds this turn and every stage passes
                            │
                            ▼
                        RESOLVED  (removed from openTurns;
                                   becomes activeRequest/Response/Patch)
```

`receive()` failure at any stage: the bound turn (if any) stays **OPEN**, `attempts++`, `nextTurn` unchanged. `change()` (task/criteria/template/selection/skill edit): every OPEN turn stays OPEN.

### What advances `nextTurn`

Exactly one call site: `buildRequest()` (`engine.ts:207`). Nothing else, ever.

### What does NOT advance it

`copyRequest` · `receive` (accept or reject) · `discardTurn` · `labelTurn` · `check` · `apply` · `change()` and all seven of its callers (`setTask :73`, `setCriteria` new, `setTemplate :81`, `addSelection :86`, `removeSelection :94`, `clearSelections :103`, `addSkill :107`, `removeSkill :116`) · session resume/name · handoff arming.

### Engine surface (final)

```ts
buildRequest(): Promise<{ request; json; warnings; turnId; secretWarnings }>
previewRequest(): Promise<{ included; omitted; estimatedTokens; allowedPaths; bytes; secretWarnings }>
  // identical packing, NO turn allocation, NO digest, NO artifact, NO commit.
  // Shares one private pack() with buildRequest so preview cannot drift.
copyRequest(turnId?): Promise<{ json; turnId; requestDigest; bytes; secretWarnings }>
  // reads turns/NNNN_request.json; requestSchema.parse; recomputes
  // sha256(canonicalize(omit(parsed,"requestDigest"))) and refuses on mismatch.
receive(raw): Promise<{ response; turnId; resolvedStale: boolean }>
discardTurn(turnId, reason?): Promise<void>
labelTurn(turnId, destination): Promise<void>
turns(): OpenTurn[]
setCriteria(criteria: string[]): Promise<void>
clearContinuation(): Promise<void>
armHandoff(on: boolean): Promise<void>
previewHandoff(): Promise<{ content: string; estimatedTokens: number; detailLevel: number }>
disclosure(json: string): { bytes; includedPaths; omitted; secretWarnings }
grantAsk(id, selectionOverride?): Promise<void>
denyAsk(id, refusal: Refusal): Promise<void>
attachCommandOutput(askId, stdout, stderr, exitCode): Promise<void>
runCommand(askId, argv): Promise<ProcessResult>   // gated; see Security
```

`buildRequest` internals, changed lines only:

- After `packContext` (`engine.ts:155`): `requiredIds` is a local `Set<string>` seeded with the handoff item id when armed. Line `:156` becomes `packed.omitted.filter(x => x.kind === "source" || requiredIds.has(x.id))`.
- Line `:197` (`activeRequest = request`) is **removed**. Replace with `openTurns.push({turnId: turn, requestDigest, builtAt, attempts: 0})` and `activeTurnId = turn`. Lines `:198-200` (deleting activeResponse/Patch/Review) are **removed** — a new build no longer invalidates an accepted patch from an earlier resolved turn.
- Cap check before the push: `if (openTurns.length >= cap) { const gone = openTurns.shift(); commit({type:"turn_expired", turnId: gone.turnId}); warnings.push(...) }`. Default cap 8, `EngineOptions.maxOpenTurns`.
- If armed, after commit: `delete state.handoff` and `commit({type:"handoff_included", throughTurnId, tokens, detailLevel})`.

`receive` internals:

1. **Before anything**: `const digest8 = sha256(raw).slice(0,8)`; `store.artifact(sid, \`../inbox/${iso}_${digest8}.raw.txt\`, raw)` (use a new `store.inbox(id,name,data)` rather than a path escape); `commit({type:"candidate_received", bytes, sha256: digest8})`. This closes the `engine.ts:218-219` hole where a candidate with no active request vanished entirely — `docs/SPEC.md:231` demands the attempt be visible.
2. `decodeFrame` → `repairTransport` → `JSON.parse` → `responseSchema.parse`, unchanged (`:228-252`).
3. Bind: `const t = openTurns.find(t => t.turnId === r.turnId && t.requestDigest === r.requestDigest)` plus `r.sessionId === state.sessionId`. No match → reject naming the open turn ids.
4. Load `t`'s persisted envelope via `store.readArtifact(sid, \`${t.turnId}_request.json\`)`, `requestSchema.parse`, recompute-and-compare its digest. **This makes binding strictly stronger than today**, which trusts an in-memory slot.
5. `maxOutputTokens` (`:250`), `inspectPatch` against **that turn's** `allowedPaths`/`maxFiles` (`:271-277`), fingerprint (`:278`), `git apply --check` (`:279`) — all already read from a `request` variable, so this is a parameter change, not a policy change.
6. Resolve asks locally; validate `coveredTurns` if a compaction action is present.
7. Accept: write `turns/NNNN_response.raw.txt` (copy of the inbox file, preserving the `docs/SPEC.md:300-305` layout), `NNNN_response.json`, `NNNN_patch.diff`; remove `t` from `openTurns`; set `activeRequest = boundRequest`, `activeResponse`, `activePatch`, `patchReview`; append ask entries; `commit({type:"response_accepted", turnId, status, resolvedStale: t.turnId !== activeTurnId, patchPaths})`.
8. Continuation guard: set `state.continuation` only when the resolved turn is not older than the turn that produced any continuation already recorded, so accepting an old partial cannot rewind a newer one.
9. Reject: `commit({type:"response_rejected", boundTurnId?, error})`; `t.attempts++` if binding succeeded.

`change()` (`engine.ts:65-72`) final body: deletes `activeResponse`, `activePatch`, `patchReview`, `projection`. Does **not** touch `activeRequest`, `openTurns`, `askLedger`, `compactions`, `chatEpoch`. `setTask` additionally `delete this.state.continuation`.

### Events emitted

| Event | Emitted by | Payload |
|---|---|---|
| `request_built` | `buildRequest` | `turnId`, `requestDigest`, `included`, `omitted` (existing, `:208-214`) |
| `request_disclosed` | `copyRequest` | `turnId`, `bytes`, `secretWarnings` |
| `turn_labeled` | `labelTurn` | `turnId`, `destination` |
| `turn_discarded` | `discardTurn` | `turnId`, `reason?` |
| `turn_expired` | `buildRequest` (cap) | `turnId` |
| `candidate_received` | `receive` step 1 | `bytes`, `sha256` |
| `response_repaired` | existing (`:236-240`) | `turnId`, `repairs` |
| `response_accepted` | `receive` | `turnId`, `status`, `resolvedStale`, `patchPaths` |
| `response_rejected` | `receive` | `boundTurnId?`, `error` |
| `criteria_changed` | `setCriteria` | `count` |
| `continuation_cleared` | `setTask`, `clearContinuation` | `turnId` |
| `ask_granted` / `ask_refused` | `grantAsk`/`denyAsk` | `id`, `display`, `refusal?` |
| `command_output_attached` | `attachCommandOutput` | `askId`, `exitCode`, `bytes` |
| `command_approved` / `command_executed` | `runCommand` | `askId`, `argv`, `sha256(argv)` / `+ code`, `durationMs`, byte counts |
| `compaction_recorded` | `receive` | `throughTurnId`, `sourceTurnId`, `sha256` |
| `handoff_included` | `buildRequest` | `throughTurnId`, `tokens`, `detailLevel` |
| `chat_ported` | `armHandoff(true)` | `chatEpoch`, `epochStartTurn` |
| `patch_checked` / `patch_applied` | existing | unchanged |

### Handoff generator (`packages/core/src/handoff.ts`, ~90 LOC, pure)

Reads `events.jsonl` and `turns/NNNN_response.json` through the port; renders four discrete detail levels, halving until `estimateTokens(content) <= budgetTokens` (default `floor(contextTokens * 0.15)`): (1) full per-turn detail with quoted summaries; (2) per-turn one-liners; (3) task history + applied paths + selections + skills; (4) one line — `N prior turns, M patches applied to K files`. It regenerates a smaller **complete** item; it never cuts a rendered one, which is what preserves whole-item budgeting. When a compaction covers a range, the quoted compaction replaces that range's per-turn detail, cited by source turn and sha256. Model-authored text is quoted, attributed, and capped at a sentence boundary with a citation to `turns/NNNN_response.json`.

The item is `kind: "evidence"`, `priority: 95`, `label: handoff:<sid8>@<throughTurn>`, generated at build time and **never stored in state**, so it cannot drift from the event log.

---

## Package plan

### `packages/server` — `@webilot/server`

```
packages/server/
  package.json
  tsconfig.json
  src/
    bin.ts          ~90   argv parsing in bin.ts:41-77 style; listen; signals; --open
    server.ts       ~70   createServer, shutdown (closeAllConnections!), EADDRINUSE
    router.ts       ~60   [method, pattern, handler][]; one :param segment; Reply type
    guard.ts        ~70   Host/Origin/Sec-Fetch/content-type/bearer; timingSafeEqual
    static.ts       ~45   extension allowlist, resolve()+startsWith containment, stat
    stream.ts       ~70   SSE: snapshot/event/desync/bye; Last-Event-ID; coalesce; ping
    snapshot.ts     ~60   Engine state -> Snapshot (small: no diff body)
    api.ts         ~180   the route table
    contract.ts     ~90   plain interfaces, zero runtime imports (shared with web)
    api-schema.ts   ~70   zod strict bodies, mirroring protocol.ts:3
```

~805 LOC.

```json
{ "name": "@webilot/server", "private": true, "type": "module",
  "exports": "./dist/index.js", "types": "./dist/index.d.ts",
  "bin": { "webilot-web": "dist/bin.js" },
  "dependencies": { "@webilot/core": "*", "@webilot/domain": "*", "@webilot/infra": "*", "zod": "^3.25.0" } }
```

**Dependency justification, one line each.** `@webilot/core` — `Engine`, `parseSelection`, `selectionLabel`, `templates`; the server imports *nothing* from `patch-policy`, `transport`, `budget`, or `canonical`, so no protocol decision can be re-derived server-side. `@webilot/domain` — types plus `SessionState` shape for the snapshot. `@webilot/infra` — `createWebilot`, `SessionStore`, `inspectRepository`. `zod` — already in the tree at 3.25.76 via `packages/domain/package.json`, so adds zero install weight, and hand-rolled body validation in a process that runs `git apply` is exactly where you don't save 40 lines. **No HTTP framework**: the whole repo is 3311 lines including tests; express 5 pulls ~60 transitive packages, fastify ~30, and this server has 24 routes, one static mount, one stream. `hono` is dependency-free but buys a router for 24 routes. **No `ws`**: Node 26 ships a WebSocket *client* global only; a server means either a dependency or ~180 lines of RFC 6455 masking/fragmentation/close-handshake. **No `clipboardy`**: the browser owns the clipboard.

`tsconfig.json` mirrors `packages/tui/tsconfig.json` with `references` to domain/core/infra.

### `packages/web` — `@webilot/web`

```
packages/web/
  package.json      { "name": "@webilot/web", "private": true, "type": "module" }  — ZERO dependencies
  tsconfig.json
  index.html        ~60   served from source; no build step copies it
  style.css        ~320   hand-written; light/dark via prefers-color-scheme
  src/
    main.ts         ~70   bootstrap: hash token, replaceState, connect, first paint
    api.ts          ~60   fetch wrapper: bearer, rev, 409/422 handling
    stream.ts       ~50   EventSource, snapshot dedupe by rev, desync -> refetch
    state.ts        ~40   Snapshot + local UI state; one subscribe()
    dom.ts          ~50   el()/text() helpers; textContent only, never innerHTML
    view/
      timeline.ts  ~180   turn cards, action cards, chat-style rendering
      diff.ts       ~90   unified diff -> DOM, +/- gutter, per-file collapse
      builder.ts   ~170   prompt builder: files, skills, template, live preview
      turns.ts      ~80   open-turn rail, labels, discard, re-copy
      asks.ts       ~90   ask cards: untrusted / verified / actions
      dock.ts       ~90   copy+paste bridge, disclosure gate
      events.ts     ~60   raw event log + artifact viewer
```

~1410 LOC (~380 of it CSS/HTML).

**Verified tsconfig** (server lane's version fails `TS6304`):

```json
{ "extends": "../../tsconfig.json",
  "compilerOptions": {
    "rootDir": "src", "outDir": "dist",
    "lib": ["ES2022", "DOM", "DOM.Iterable"],
    "types": []
  },
  "include": ["src/**/*.ts"] }
```

Non-composite (so no `.d.ts` litter and no `TS6304`), `types: []` overrides the inherited `types: ["node"]` (`tsconfig.json:20`), `module`/`moduleResolution` stay `NodeNext` from the root — a **feature**, not a workaround: I verified it errors `TS2835` on a relative import missing `.js` and emits byte-clean browser ESM (`import { n } from "./dep.js";`). Root `tsconfig.json` gains `"exclude": ["packages/web/src"]` beside `include` (line 22), since the root pass has no DOM lib.

**Type sharing without a runtime dependency**: `packages/server/src/contract.ts` exports plain interfaces with no runtime imports; `packages/web` imports them `import type` only. `verbatimModuleSyntax: true` (`tsconfig.json:18`) plus the eslint `consistent-type-imports` rule (`eslint.config.js:20`) prove nothing is emitted. `packages/web` never sees zod, the engine, or fs/git.

**No bundler, no framework, no CSS framework, no markdown library, no syntax highlighter.** Over loopback, one request per module is free.

### Static mounts and root resolution

`const webRoot = fileURLToPath(new URL("../../web/", import.meta.url))` from `packages/server/dist/*.js` resolves to `packages/web/`, so `node packages/server/dist/bin.js` works from any cwd. `/` → `index.html`, `/style.css` → `style.css`, `/app/*` → `dist/*`.

### Root `package.json` — the exact diff

```diff
   "scripts": {
     "dev": "tsx packages/cli/src/bin.ts",
-    "typecheck": "tsc --noEmit",
+    "typecheck": "tsc --noEmit && tsc -p packages/web --noEmit",
     "lint": "eslint .",
     "format": "prettier --write .",
     "format:check": "prettier --check .",
     "test": "npm run build --silent && node --import tsx --test \"test/**/*.test.ts\"",
-    "build": "tsc -b packages/domain packages/core packages/infra packages/tui packages/cli",
+    "build": "tsc -b packages/domain packages/core packages/infra packages/tui packages/cli packages/server && tsc -p packages/web",
+    "web": "node scripts/web.mjs",
+    "web:dev": "node scripts/web.mjs --watch",
+    "start": "node packages/server/dist/bin.js",
     "check": "npm run format:check && npm run lint && npm run typecheck && npm test && npm run build"
   },
   "bin": {
-    "webilot": "packages/cli/dist/bin.js"
+    "webilot": "packages/cli/dist/bin.js",
+    "webilot-web": "packages/server/dist/bin.js"
   },
```

`"workspaces": ["packages/*"]` (line 8) auto-includes both new packages — no change. `eslint.config.js:16` already scopes to `packages/**/*.ts`, and typescript-eslint's `eslint-recommended` layer disables `no-undef` for TS files, so DOM globals need no config change (verify with one `npx eslint packages/web` during Group E). `.prettierignore` and `.gitignore` (`dist/` matches at any depth) need no change.

### `scripts/web.mjs` (~40 LOC, no dependency, no shell)

```js
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const tsc = require.resolve("typescript/bin/tsc");
const projects = ["packages/domain","packages/core","packages/infra","packages/tui","packages/cli","packages/server"];
const watch = process.argv.includes("--watch");
const rest = process.argv.slice(2).filter((a) => a !== "--watch");
const args = rest.length ? rest : ["."];
const run = (a) => spawn(process.execPath, a, { stdio: "inherit" });
if (watch) {
  run([tsc, "-b", ...projects, "--watch", "--preserveWatchOutput"]);
  run([tsc, "-p", "packages/web", "--watch", "--preserveWatchOutput"]);
  run(["--watch", "packages/server/dist/bin.js", ...args]);
} else {
  run([tsc, "-b", ...projects]).on("exit", (c) => c ? process.exit(c)
    : run([tsc, "-p", "packages/web"]).on("exit", (c2) => c2 ? process.exit(c2)
      : run(["packages/server/dist/bin.js", ...args])));
}
```

Spawning `process.execPath` with a resolved JS entry means no `.cmd` shims, no PATH quoting, no shell metacharacters — Windows works. `node --watch` is built in since Node 22 and runs the *same* dist artifacts as production, so there is no dual-pipeline drift.

**Fresh clone to working UI:**

```sh
git clone https://github.com/theokyr/webilot.git
cd webilot
npm install
npm run web -- .
```

One line on stdout: `webilot-web http://127.0.0.1:4319/#t=<token>`. `--open` spawns `xdg-open`/`open`/`cmd /c start` with an argv vector and swallows failure. Production is the same command; the built frontend is served from disk by the same process. `--port 0` prints the chosen port.

---

## API surface

Conventions: every mutation is `POST` with `content-type: application/json`, `Authorization: Bearer <token>`, and body `{ rev, ... }`; a rev mismatch is **409 `{code:"stale", rev}`** with no state touched. Every mutation returns `{rev, snapshot}` and broadcasts the same snapshot on SSE; clients dedupe by `rev`. Engine calls are serialized through one promise chain with `busy` in the snapshot. Errors are `{code, message}` where `message` is the engine's own text verbatim (`engine.ts:158-160,251,258,281,339`) — never reworded. Session-scoped routes return **409 `{code:"no-session"}`** until a session is created or resumed.

| Method | Path | Request body | Response body | Event |
|---|---|---|---|---|
| GET | `/` | — | `index.html` (unauth, inert, CSP) | — |
| GET | `/app/*`, `/style.css` | — | static asset | — |
| GET | `/api/health` | — | `{ok, contract:"webilot-web/1", repoRoot, repoName, branch, dirty, pid, port, commandsEnabled}` | — |
| GET | `/api/events?t=&rev=` | — | SSE: `snapshot`\|`event`\|`desync`\|`bye` | — |
| GET | `/api/snapshot` | — | `Snapshot` | — |
| GET | `/api/sessions` | — | `[{sessionId,name,createdAt,updatedAt,task,nextTurn,openTurns,current,locked:{pid,hostname,at}\|null,readable,loadError?,verified:false}]` | — |
| POST | `/api/sessions` | `{rev,name?}` | `{rev,snapshot}` | `session_created` |
| POST | `/api/sessions/resume` | `{rev,query}` | `{rev,snapshot}` / 409 + owner JSON | `session_resumed` |
| POST | `/api/sessions/copy` | `{rev,name?}` | `{rev,snapshot}` | `session_copied` |
| POST | `/api/session/name` | `{rev,name}` | `{rev,snapshot}` | `session_named` |
| GET | `/api/session/events?after=&limit=` | — | verified `SessionEvent[]` | — |
| GET | `/api/session/turns` | — | artifact inventory | — |
| GET | `/api/session/turns/:turnId/:artifact` | — | raw bytes, `text/plain` (allowlisted names only) | — |
| POST | `/api/session/task` | `{rev,task}` | `{rev,snapshot}` | `task_changed` (+`continuation_cleared`) |
| POST | `/api/session/criteria` | `{rev,criteria:string[]}` | `{rev,snapshot}` | `criteria_changed` |
| POST | `/api/session/template` | `{rev,template}` | `{rev,snapshot}` | `template_changed` |
| GET | `/api/templates` | — | `[{id,text}]` | — |
| GET | `/api/files?q=&limit=` | — | `string[]` from `git ls-files -co --exclude-standard` | — |
| GET | `/api/file?path=&start=&end=` | — | `{label,content,estimatedTokens,kind}` — the *exact* packed bytes incl. the `[[webilot:eof …]]` sentinel (`context.ts:57-58`) | — |
| POST | `/api/context` | `{rev,spec}` | `{rev,snapshot}` | `context_added` |
| POST | `/api/context/remove` | `{rev,value}` | `{rev,snapshot}` | `context_removed` |
| POST | `/api/context/clear` | `{rev}` | `{rev,snapshot}` | `context_cleared` |
| GET | `/api/skills` | — | `[{name,selected}]` | — |
| POST | `/api/skills` | `{rev,name}` | `{rev,snapshot,canonical}` | `skill_added` |
| POST | `/api/skills/remove` | `{rev,name}` | `{rev,snapshot}` | `skill_removed` |
| GET | `/api/request/preview` | — | `{included,omitted,estimatedTokens,allowedPaths,bytes,secretWarnings}` — **no turn allocated** | — |
| POST | `/api/request/build` | `{rev}` | `{rev,snapshot,turnId,requestDigest,json,bytes,included,omitted,warnings,secretWarnings}` | `request_built` (+`turn_expired`, `handoff_included`) |
| GET | `/api/request/:turnId` | — | persisted `turns/NNNN_request.json` bytes, digest-rechecked | `request_disclosed` |
| POST | `/api/turns/:turnId/label` | `{rev,destination}` | `{rev,snapshot}` | `turn_labeled` |
| POST | `/api/turns/:turnId/discard` | `{rev,reason?}` | `{rev,snapshot}` | `turn_discarded` |
| POST | `/api/response/receive` | `{rev,raw}` | 200 `{rev,snapshot,turnId,resolvedStale,status,summary,actions,patchReview}` / **422** `{code:"rejected",message}` | `candidate_received` + `response_accepted`\|`response_rejected` |
| GET | `/api/session/patch` | — | `text/x-diff` (kept out of the snapshot) | — |
| POST | `/api/patch/check` | `{rev}` | `{rev,snapshot}` | `patch_checked` |
| POST | `/api/patch/apply` | `{rev}` | `{rev,snapshot}` | `patch_applied` |
| GET | `/api/asks` | — | `AskEntry[]` + resolutions | — |
| POST | `/api/asks/:id/grant` | `{rev,spec?}` | `{rev,snapshot}` | `ask_granted` (+`context_added`) |
| POST | `/api/asks/:id/deny` | `{rev,refusal}` | `{rev,snapshot}` | `ask_refused` |
| POST | `/api/asks/:id/output` | `{rev,stdout,stderr,exitCode}` | `{rev,snapshot}` | `command_output_attached` |
| POST | `/api/asks/:id/run` | `{rev,argv}` | `{rev,snapshot,code,stdout,stderr}` / **403** without `--allow-commands` | `command_approved`,`command_executed` |
| POST | `/api/handoff/arm` | `{rev,on}` | `{rev,snapshot}` | `chat_ported` |
| GET | `/api/handoff/preview` | — | `{content,estimatedTokens,detailLevel}` — the exact Markdown before it is ever sent | — |
| POST | `/api/compact` | `{rev}` | `{rev,snapshot,turnId,json}` | `request_built` |
| POST | `/api/shutdown` | `{rev}` | `{ok:true}` | — |

**Snapshot shape** (kept under ~8 KB by excluding the diff body):

```ts
interface Snapshot {
  rev: number; busy: boolean; hasSession: boolean;
  repo: { root: string; name: string; branch: string; dirty: boolean };
  session?: { id: string; name?: string; createdAt: string; updatedAt: string;
              chatEpoch: number; epochStartTurn: string };
  task: string; acceptanceCriteria: string[]; template: string;
  selections: Array<{ index: number; label: string; path: string; start?: number; end?: number|null }>;
  skills: { available: string[]; selected: string[] };
  nextTurn: number; openTurns: OpenTurn[]; activeTurnId?: string;
  projection?: PackingProjection;
  response?: { turnId: string; status: string; summary: string; actions: ResponseAction[]; resolvedStale: boolean };
  patchReview?: PatchReview; patchRev?: number;
  asks: AskEntry[]; compactions: Array<{throughTurnId;sourceTurnId;sha256}>;
  handoffArmed: boolean; continuation?: { turnId: string };
}
```

**SSE mechanics.** `id: <rev>`; honour `Last-Event-ID`; heartbeat `:ping\n\n` every 15 s; `res.socket?.setNoDelay(true)`, `res.setTimeout(0)`, `x-accel-buffering: no`. Coalesce: hold one `pendingSnapshot` per client, write only when the previous write returned true or `drain` fired, drop superseded snapshots. Events are never dropped; past a 256-event ring send `event: desync` and let the client re-fetch. Shutdown: `server.close()` → `bye` + `res.end()` to every client → **`server.closeAllConnections()`** (without it, open SSE sockets keep the loop alive, `close()` never resolves, the process is eventually killed hard, and `writer.lock` is stranded into the deliberately-manual recovery of `docs/SPEC.md:311` — this is the single most likely operational bug in the package) → 2 s `setTimeout(...).unref()` hard-exit fallback.

**Lock lifecycle.** Boot acquires nothing: `createWebilot(repo, {open:false, skillRoots})` — a new `CreateWebilotOptions.open?: boolean` guarding `webilot.ts:19` — so 20 dev restarts create zero sessions. Exactly one locked session per server process, because `SessionStore` has exactly one `lockPath` (`session-store.ts:10`). On a failed `switchSession`, set `hasSession=false`, broadcast `desync`, and refuse every session-scoped route until an explicit resume succeeds. Exit paths copied verbatim from `packages/cli/src/bin.ts:109-111`, plus `SIGHUP` → 129. `EADDRINUSE` is fatal and names the likely cause; never auto-increment.

---

## UI plan

Single page, three regions plus a persistent dock. Not a chat clone — a **transport console that reads like a transcript**.

```
┌───────────────┬────────────────────────────────────────┬──────────────────┐
│ SESSIONS      │  TIMELINE                              │  INSPECTOR       │
│ ▸ refactor-a  │  ╭─ 0005 · you ─────────────────────╮  │  [Prompt]        │
│ ▸ spike-b  🔒 │  │ implement · 4 items · 3.2k tok    │  │  [Patch]         │
│               │  │ Make approval select the next…    │  │  [Asks]          │
│ OPEN TURNS    │  │ src/review.ts  src/store.ts:1-40  │  │  [Events]        │
│ 0007 chat B ⧉ │  ╰───────────────────────────────────╯  │  [Handoff]       │
│ 0005 chat A ⧉ │  ╭─ 0005 · model · complete ────────╮  │                  │
│               │  │ Advance to the next unapproved…   │  │                  │
│ chat #2       │  │ ▸ patch  2 files  +12 −3   [diff] │  │                  │
│ since 0004    │  │ ▸ ask    src/store.ts:1-40  ✓ ✗   │  │                  │
│               │  │ ▸ cmd    npm test -- review  ⧉ ⇤  │  │                  │
│               │  │ ▸ note   The reducer is pure…     │  │                  │
│               │  ╰───────────────────────────────────╯  │                  │
├───────────────┴────────────────────────────────────────┴──────────────────┤
│  [ Build 0008 ]  [ ⧉ Copy 0007 ]  ┆  ⇤ Paste response here…      [Accept] │
└────────────────────────────────────────────────────────────────────────────┘
```

### Screens / regions

**Left rail — sessions and open turns.** Sessions listed with a lock badge showing `pid@hostname since HH:MM` from `writer.lock/owner.json` (`session-store.ts:63-73`) and the exact `rm -r <path>` recovery command as *selectable text* — there is no unlock route, ever (`docs/SPEC.md:311`). Unreadable sessions render greyed with their `loadError`, never omitted (fixing the silent swallow at `session-store.ts:26-30`), and the list is labelled *unverified* because `list()` passes `verify=false` at `:27`. Below: the **open-turn rail** — the direct answer to goal 9. Each open turn shows `turnId`, age, an editable destination label ("chat B"), attempt count, a re-copy button (`⧉`, no turn burned), and a discard button. A chat-epoch badge reads `chat #2 · since 0004`.

**Center — timeline.** Alternating operator/model cards per turn, oldest at top, ordered by turn ID. Operator card: template, task, acceptance criteria, context chips (each chip = one packed item, click to view exact packed bytes), token meter, request digest prefix, `⧉` re-copy. Model card: status pill (`complete`/`needs_context`/`partial`), summary, then one **action card** per action — this is the "tool call" rendering:

- **patch** — file count, `+adds/−dels`, byte size, then the diff rendered structurally by `view/diff.ts`: per-file collapsible section, gutter line numbers from the `@@` headers, `+`/`−` background bands. Locally parsed facts (`PatchReview`) are visually separated from the model's `summary` with a `verified locally` marker, per `docs/SPEC.md:289`.
- **request_context** — one ask card per ask, three visually distinct zones: the model's `reason` (badged *untrusted, from web chat*), the local resolution (badged *verified locally*: real normalized path, real line count, real `estimatedTokens` from `context.sourceItem`), and the actions **Approve** / **Approve narrowed** (operator edits the range before granting — the common case when a model asks for a 4,000-line file it needs 40 lines of) / **Deny** with a refusal enum. A `search` ask renders its hits as `path:line` coordinates that are click-to-select-as-context.
- **request_command** — argv rendered one element per line (never re-joined into a shell string; the re-joined string is the artifact that lies), plus `purpose`. Two buttons: `⧉ Copy argv` and `⇤ Paste output`, which opens a textarea and attaches the result as an `evidence` item. When `--allow-commands` is on, a third button `▶ Run` opens a confirm showing the resolved absolute program path, the constructed environment, and the cwd.
- **suggest_command** — same rendering, marked `inert · never executed`, copy-only. No run button in any configuration.
- **compaction** — the digest text plus the validated `coveredTurns` range, badged `verified against packed history`.
- **note** — prose, `textContent` only.

Stale resolution is loud: when `resolvedStale` is true the model card carries a band reading `answered turn 0005 while 0007 is open`, and, if the bound turn's `allowedPaths` contains paths no longer selected, a second band: `turn 0005 authorized src/store.ts, which is no longer in your context`. The apply is **not** refused — the authorization was legitimately derived from the operator's own selection at build time and refusing would break the exact recovery the fix exists to enable — but the temporal gap is visible, which is what goal 8 actually requires.

**Right inspector — five tabs.**
- **Prompt** (goal 4): template picker with full template text shown (`GET /api/templates`); task and criteria editors; a file picker fed by `git ls-files -co --exclude-standard` with fuzzy filter, range entry, and a preview showing the *exact bytes that would be packed* including the EOF sentinel; skills list; then the live **packing preview** from `GET /api/request/preview` — ordered included/omitted items with per-item token counts, a capacity bar, the derived `allowedPaths`, byte size, and secret-scan warnings. All of this with **no turn allocated**. This is the single most important addition for goals 4 and 9.
- **Patch** — the review from `GET /api/session/patch`, plus `Check` and `Apply` with the fingerprint state.
- **Asks** — the ledger, grouped granted / refused / pending, with the refusal enum visible.
- **Events** — the verified `events.jsonl` tail streamed live, plus an artifact browser over `turns/` and `inbox/` that can show the raw candidate and the repaired candidate side by side (`docs/SPEC.md:363` requires that distinction).
- **Handoff** (goals 10, 11) — `Preview handoff` renders the exact Markdown before it is ever sent; `Arm` sets `handoff.armed`; a `Compact` button builds a compaction turn. The "start a new web chat" flow is: Compact (optional) → Arm → Build → Copy → paste as message 1 of the new chat.

### Copy/paste bridge

The dock is always visible and has exactly three controls.

1. **Build** — shows the turn it will allocate (`Build 0008`) and, on hover, `will not retire 0007`. Clicking opens the **disclosure gate** in the same click's user-activation window: bytes, included paths, omitted-item warnings, secret-scan warnings, and a destination line reading `a shared clipboard and an untrusted web chat provider` — or, when a handoff is armed, `…a **different** conversation that has not seen this material`. Confirm → `POST /api/request/build` → `navigator.clipboard.writeText(json)` on the same activation. Chromium expires transient activation across an async round trip, so build-then-disclose-then-copy must be one gesture; the fallback is a read-only `<textarea>` with select-all plus a `Download request.json` link.
2. **Copy `<turn>`** — one button per open turn, fetching `GET /api/request/:turnId` (persisted artifact bytes, digest-rechecked). Zero turn cost. Emits `request_disclosed`.
3. **Paste target** — a textarea with a `paste` handler and a `Read clipboard` button. Ctrl/Cmd-Enter posts `{raw}` **byte-exact**: no trim, no CRLF normalization, no re-serialization. `decodeFrame` already tolerates surrounding whitespace (`transport.ts:6`) and the raw artifact must be what the operator pasted. 422 renders the engine's message verbatim next to the textarea with the text still in it, so the operator can paste a correction against the same turn.

`navigator.clipboard` requires a potentially-trustworthy origin; `http://127.0.0.1:*` and `http://localhost:*` qualify, which is another reason the loopback bind is load-bearing — a LAN IP would silently lose the API.

### Frontend state shape

```ts
let snapshot: Snapshot | null;      // from SSE, dropped if rev <= current (VS Code's
let rev = 0;                        // monotonic discipline, extension.ts:216,226,252)
let token: string;                  // memory + sessionStorage; never on disk
const ui = {
  panel: "prompt" | "patch" | "asks" | "events" | "handoff",
  selectedTurn: string | null,
  pasteBuffer: string,
  expandedFiles: Set<string>,
  error: { code: string; message: string } | null,
};
```

One `subscribe(render)`; `render` diffs nothing — it rebuilds the affected region's DOM. At this scale that is correct and is ~40 lines instead of a framework.

**Every model-authored string** — `summary`, `note.text`, `suggest_command.command`, `request_command.purpose`, ask `reason`, compaction `digest` — is rendered via `textContent` or `createElement`, never `innerHTML`, matching what the VS Code webview already does (`extensions/visual-studio-code/src/extension.ts:252`).

---

## Security

### Loopback server boundary

Loopback alone is **not** sufficient: every local uid reaches 127.0.0.1; the operator's browser is the same browser that has the untrusted web chat open; DNS rebinding turns any remote page into a loopback client; and this server's authority is `git apply` into the live worktree (`engine.ts:340` → `git-repository.ts:41`).

1. **Bind** `127.0.0.1` explicitly — not `::`, not `0.0.0.0`, not the default. `--host` accepts only `127.0.0.1` or `::1`.
2. **Host** must be exactly `127.0.0.1:<port>`, `[::1]:<port>`, or `localhost:<port>`. This is the anti-rebinding control: rebinding survives an Origin check but cannot forge Host.
3. **Origin**, when present, must equal `http://127.0.0.1:<port>` or `http://localhost:<port>`. Absent Origin is allowed only for GET/HEAD.
4. **`Sec-Fetch-Site`**, when present, must be `same-origin` or `none`.
5. **Content-type** `application/json` is required on every mutating route (415 otherwise), and **no CORS is implemented at all** — no preflight handler, no `Access-Control-Allow-Origin`. A JSON content-type forces a preflight, and the preflight has nothing to succeed against. Consequence: every mutation is a POST; there is no `DELETE /api/context/:x`.
6. **Token**: 32 bytes from `randomBytes(32).toString("base64url")`, compared with `timingSafeEqual` after a length check, delivered in the URL **fragment** (`#t=…`) so it never reaches the server, a Referer header, or a proxy log. `index.html` is inert and unauthenticated; its bootstrap reads `location.hash`, keeps the token in memory, and calls `history.replaceState` immediately. Never written to disk except via an explicit `--token-file` at mode `0o600`. **No cookies** — cookies are ambient authority and reintroduce CSRF.
7. **SSE exception**: `?t=` is accepted on `GET /api/events` **and nowhere else**, because `EventSource` cannot set headers and its automatic reconnect plus `Last-Event-ID` is the whole reason to choose SSE. A cross-origin `<img>`/`<form>` gadget can at worst open a read-only stream it cannot read.
8. **CSP** on every served HTML: `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`. No `'unsafe-inline'` is needed because the frontend ships as real files. Plus `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`. **Any future relaxation of `script-src 'self'` converts the sessionStorage token into an exfiltration target** — document that in `packages/server/src/guard.ts`.
9. **Static serving**: extension allowlist (not sniffing); `decodeURIComponent` then reject `\0`; `resolve(join(webRoot, rel))` must equal `webRoot` or start with `webRoot + sep`; `stat().isFile()`. No listing, no symlink escape.
10. **Body limit** 4 MiB, socket destroyed with 413 past it.

### Command-execution boundary

Stated bluntly in `docs/SPEC.md` §6.5, not in a footnote: **Webilot does not sandbox.** No container, no seccomp, no network namespace. Any approved command reads the whole repository and can exfiltrate it. The allowlist is the only real control. A security claim you cannot back is worse than none.

**Default posture: execution is off.** `request_command` ships fully as an *ask* with copy-argv and paste-output, which delivers user goal 7 with zero execution surface.

When `--allow-commands` is passed:

- **MUST NOT** pass argv to a shell. `spawn(program, args, { shell: false, cwd: repoRoot, windowsHide: true, stdio: ["ignore","pipe","pipe"] })`, following `git-repository.ts:6-21`, never the regex tokenizer at `packages/infra/src/editor.ts:5-8`.
- **MUST NOT** accept an `argv[0]` containing `/`, `\`, or `..`, or an absolute path. The program resolves from a pinned PATH, never from the repository; otherwise `./node_modules/.bin/x` is arbitrary model-chosen code.
- **MUST NOT** inherit the environment. Construct `{PATH, HOME, LANG, TZ}` — an allow-list, because a deny-list loses to the next `AWS_*` variable.
- **MUST NOT** set cwd outside the inspected repository root.
- **MUST NOT** allow `sudo`, `env`, `sh`/`bash`/`zsh`, `python`, `node -e`, `npx`, `curl`, `wget`, `ssh`, or any `git` subcommand outside a read-only set — `git` rewrites the worktree, which `AGENTS.md:18` forbids outright.
- **MUST NOT** persist an approval. No "always allow", no session auto-approve, no remembered argv. Every invocation is a fresh explicit approval even for a byte-identical repeat. The allowlist decides what may be *offered*; it never decides what runs.
- **MUST NOT** execute during `receive`, `buildRequest`, `check`, `apply`, or any render. `POST /api/asks/:id/run` is a distinct operator action, architecturally sibling to apply.
- **MUST NOT** feed output back automatically. Output becomes a candidate the operator explicitly attaches.
- **MUST** invalidate `patchReview` after any execution and require a fresh `/check`. `npm test` writes snapshots; `npm run build` writes dist. Refusing this — by, say, only invalidating on mtime change — reintroduces exactly the TOCTOU gap `engine.ts:337-339` exists to close.
- **Allowlist location**: `${XDG_CONFIG_HOME:-~/.config}/webilot/commands.json`, keyed by repository root, **outside the repository**. Ships empty. A curated set (`git log --oneline -20`, `git diff --stat`, `git status --porcelain`) is documentation only, never a default.
- Caps: 64 KiB per stream, 120 s wall time, stdin closed so nothing can prompt-and-hang.
- Artifacts `turns/NNNN_command_<n>.json|.stdout.txt|.stderr.txt`; events carry `sha256` of the canonicalized argv actually approved.
- **`forbiddenActions`** (`engine.ts:187`) must stop advertising `execute_commands` when a non-empty allowlist exists; use `execute_commands_locally` for the still-true part (the model never executes anything itself). A protocol field that lies is worse than an absent one.
- A `policy:commands` `instruction` item at priority 100 advertises the offerable argv prefixes to the model, so it stops burning turns proposing commands that are always denied. Zero schema change.

---

## Build order

Twelve groups. Groups sharing a file are sequential; groups in the same wave touch disjoint files and run in parallel.

**Wave 0 — sequential, blocks everything.**

- **G0 · `packages/domain/src/{protocol.ts, session.ts}`** — the schema and state deltas from *Protocol surface* verbatim. Also publish, as a comment block or a `docs/` note, the exact signatures of `handoff.ts`, `ask-policy.ts`, `command-policy.ts`, and `SessionStorePort` so waves 1 and 2 can start against them. One agent. ~110 LOC.

**Wave 1 — parallel, four agents, disjoint files.**

- **G1 · `packages/core/src/ports.ts` + `packages/infra/src/session-store.ts` + `packages/infra/src/webilot.ts`** — `acquire(id): Promise<string>` returning the lock path; `release(path?)`; `create()` no longer acquires while a lock is held; `readArtifact(id,name)`; `readEvents(id, afterHash?, limit?)` reusing the parse/verify logic at `session-store.ts:133-157`; `inbox(id,name,data)`; `summaries()` that reports load failures instead of swallowing them (`:26-30`); legacy defaults for the five new state fields; `CreateWebilotOptions.open?: boolean` guarding `webilot.ts:19`. ~130 LOC.
- **G2 · `packages/core/src/{handoff.ts, ask-policy.ts, command-policy.ts, templates.ts}`** — four new pure modules plus the `compact` template. No `engine.ts` edits. ~290 LOC.
- **G3 · `packages/infra/src/{git-repository.ts, process.ts}`** — `listFiles(root)` via `git ls-files -co --exclude-standard`; `searchFixed(root, query, scope)` via `git grep -nF` (fixed-string only, 50 hits, 200 bytes/line); `ProcessPort.run(root, argv, env, timeoutMs, maxBytes)` argv-only. ~90 LOC.
- **G4 · `docs/{SPEC.md, PROTOCOL.md, ARCHITECTURE.md}` + `AGENTS.md`** — the entire *Spec delta*. Zero code contention; runs the whole time. ~200 lines of prose.

**Wave 2 — sequential within itself, one agent, the contention point.**

- **G5 · `packages/core/src/engine.ts` + `packages/core/src/index.ts`** — the *Turn model* section in full: open-turn set, `copyRequest`, `previewRequest` sharing a private `pack()`, `receive` raw-before-binding + bound-turn constraint evaluation, `setCriteria`, `clearContinuation`, `discardTurn`, `labelTurn`, `armHandoff`, `grantAsk`/`denyAsk`, `attachCommandOutput`, `runCommand`, acquire-before-release in `switchSession`/`newSession`/`copySession`, `requiredIds`, `forbiddenActions` correction. Depends on G0–G3. **One agent; do not split.** ~340 LOC changed/added.

**Wave 3 — parallel, three agents, disjoint files. Only G8 blocks on G5.**

- **G6 · `packages/server/src/**`** — the whole package. May start against the G0/G5 signatures before G5 lands; integrates after. ~805 LOC.
- **G7 · `packages/web/**`** — the whole frontend. Depends only on `packages/server/src/contract.ts`, which G6 writes first as its opening commit. ~1410 LOC.
- **G8 · `packages/tui/src/{app.ts, commands.ts}` + `packages/cli/src/bin.ts`** — new commands `/turns`, `/copy-request [turn]`, `/discard <turn>`, `/label <turn> <text>`, `/handoff arm|off|show`, `/compact`, `/asks`, `/grant`, `/deny`, `/continuation clear`, `/unlock <session>`; hoist `secretWarnings` (`app.ts:14-21`) to core and call `engine.disclosure()`; replace the criteria hack (`app.ts:66-72`, `bin.ts:121-124`) with `setCriteria`; add `--resume <name-or-id>` and `--allow-commands`. Strictly after G5. ~170 LOC.

**Wave 4 — parallel, two agents.**

- **G9 · `test/**`** — the *only* new tests, deliberately few:
  - `test/turn-lifecycle.test.ts` (~90 lines, five cases): re-copy allocates no turn; a stale open turn resolves against its own `allowedPaths`; a discarded turn's reply is rejected naming the open turns; an unbound candidate still leaves an `inbox/` artifact and a `candidate_received` event; the cap emits `turn_expired`.
  - `test/evidence.test.ts:112-129` **inverts** — assert `projection === undefined` **and** `openTurns.length === 1` after `addSelection`, and that the pre-change request's reply is now ACCEPTED with `resolvedStale: true`. This is the behavioral pin of the whole fix.
  - `test/authorization.test.ts:223-235` — **unchanged**, and that is the point: rejecting content-digest dedup preserved it.
  - `test/session-store.test.ts` — one legacy case: a projection with `activeRequest` and no `openTurns` loads with a one-element derived array; a non-array `openTurns` is malformed.
  - `test/server.test.ts` (~80 lines, four cases): the guard rejection matrix (missing/wrong token, `Host: evil.com`, `Origin: http://evil.com`, `content-type: text/plain` → 401/403/415); lock lifecycle including `writer.lock` removal after shutdown; the rev guard returning 409 with `nextTurn` unchanged; reject→retry (422, raw artifact present, same turn still open, then 200).
  - One ~20-line authorization test mirroring `test/authorization.test.ts:40-69`: build with an armed handoff naming `src/store.ts` as previously applied while only `a.txt` is selected; assert `allowedPaths === ["a.txt"]` and that a patch to `src/store.ts` is rejected with `/Unauthorized patch path/`.
  - **No tests** for router path matching, MIME mapping, SSE frame formatting, `/turns` rendering, turn labels, or the handoff detail ladder beyond determinism and token ceiling. Those are change-detector tests.
- **G10 · `extensions/visual-studio-code/src/extension.ts` + rebuild** — the bundled zod copy must be rebuilt (`package.json:79`, esbuild), and the disclosure modal (`extension.ts:169-177`) must be switched to `engine.disclosure()` so all three adapters share one `docs/SPEC.md:329` gate instead of the current three-way divergence.

**Wave 5 — sequential, single owner, last.**

- **G11 · `package.json`, `tsconfig.json`, `scripts/web.mjs`** — the exact script diff, `"exclude": ["packages/web/src"]`, the new bin entry, `scripts/web.mjs`. Touched implicitly by G6/G7; make it one owner at the end so the wiring lands once. Then run `npm run check` end to end.

**Contention summary:** `engine.ts` is owned by G5 alone. `session-store.ts` by G1 alone. `package.json`/`tsconfig.json` by G11 alone. Every other file has exactly one group.

**Honest LOC:** ~3,545 added or changed against a 3,311-line tree including tests. This roughly doubles the project. The largest single line item is `packages/web` at ~1,410 (~380 of it CSS/HTML), which is unavoidable if goals 5, 6, and 8 are taken seriously.

---

## Explicitly out of scope

- **A version bump.** `webilot/1` survives; every change is additive on producer-owned surface or a strictly-more-permissive refinement.
- **Content-digest turn deduplication.** `copyRequest` removes the motivation; the cost was a second digest concept, `repository.dirty` instability, and a broken overflow test.
- **A first-class `Attempt` entity.** `events.jsonl` plus content-hashed `inbox/` files already retain every attempt's raw bytes; `OpenTurn.attempts` is a display counter.
- **The `outline` ask.** The file picker lists files; `search` covers location.
- **`scope`, `decisions`, `openQuestions` on the compaction action.** Structured prose the harness never reads.
- **New response statuses.** `needs_context` and `partial` already carry the semantics.
- **Four context kinds.** One (`evidence`); required-ness is a core-local set, never a wire field.
- **A repository-controlled command allowlist.** `.webilot/commands.json` means a cloned repository chooses what may execute.
- **Command execution on by default.** Off unless `--allow-commands`; the ask itself works with zero execution surface.
- **Sandboxing, network isolation, or persisted command approvals.** Stated as non-goals in `docs/SPEC.md` §23 rather than implied by silence.
- **WebSocket.** No built-in server in Node; SSE gets reconnect and replay for free.
- **Any HTTP framework, bundler, frontend framework, CSS framework, markdown library, or syntax highlighter.** Diffs render structurally with `+`/`−` bands; no language-aware colouring in v1.
- **Multiple simultaneous sessions per server process.** `SessionStore` has exactly one `lockPath` (`session-store.ts:10`); the committed rule is one server process = one repository = one locked session.
- **Multiple repositories per server process.** Same reason.
- **A `force=true` unlock route.** The UI shows the owner and the `rm -r` command as text. Stale-lock recovery stays deliberately manual (`docs/SPEC.md:311`).
- **A `reviewDigest` apply gate.** Binding apply to what the UI *fetched* does not prove a human *read* it; `engine.ts:337-339` remains the only mechanically sound property, and operator review remains the content-safety gate.
- **Multi-digest injection.** Exactly one handoff item, containing at most the latest compaction.
- **Event-log replay as a state loader**, **remote session sync**, **browser DOM automation** — unchanged non-goals from `docs/SPEC.md:412-425`.
- **Making `/copy` (session copy) do anything new.** It stays the history-dropping fork it is (`session-store.ts:34-59`); the handoff replaces it as the "new web chat" gesture and the SPEC says so.
---

## G0 published signatures

Wave 0 has landed `packages/domain/src/{protocol.ts,session.ts}`. The signatures below are the
contract for waves 1 and 2. Everything under "domain (landed)" is fact; everything under
"expected" is the shape G0 wrote its types against and the shape downstream groups must produce.

### domain (landed)

```ts
// protocol.ts — exported values unchanged in name: contextItemSchema, requestSchema,
// actionSchema, responseSchema. requestSchema has no new top-level fields. No z.default() anywhere.
export const contextItemSchema: ZodObject<{ kind: ZodEnum<["instruction", "source", "evidence"]>; … }>;

export type ContextItem = { id: string; kind: "instruction" | "source" | "evidence";
  label: string; content: string; priority: number; estimatedTokens: number };

export type ContextAsk =
  | { ask: "file"; path: string; start?: number; end?: number | null; reason: string }
  | { ask: "search"; query: string; scope?: string; reason: string }
  | { path: string; reason: string };                       // legacy, normalize on receipt

export type RequestContextAction = { type: "request_context"; requests: ContextAsk[] };  // 1..5
export type RequestCommandAction = { type: "request_command"; argv: string[];            // 1..24
  purpose: string; expect: "stdout" | "stderr" | "both" | "exit_code" };
export type CompactionAction = { type: "compaction"; digest: string; coveredTurns: string[] };

export type ResponseAction =
  | { type: "patch"; summary: string; unifiedDiff: string }
  | RequestContextAction | RequestCommandAction | CompactionAction
  | { type: "suggest_command"; command: string; purpose: string }
  | { type: "note"; text: string };
```

Discriminating a `ContextAsk`: `"ask" in a` is the legacy test. `a.ask === "file"` narrows to the
file shape. Caps: `reason`/`purpose` 280, `query` 200, `scope` 120, `digest` 20000,
`coveredTurns` entries match `/^(?:\d{4}|\d{5,})$/`.

```ts
// session.ts
export type TemplateId = "implement" | "investigate" | "repair-patch" | "review" | "compact";

export interface OpenTurn { turnId: string; requestDigest: string; builtAt: string;
  attempts: number; destination?: string }
export type Refusal = "declined" | "not_found" | "unsafe_path" | "too_large" | "budget"
  | "duplicate" | "not_allowlisted";
export interface AskEntry { id: string; turnId: string; kind: "file" | "search" | "command";
  display: string; reason: string; status: "pending" | "granted" | "refused" | "answered";
  refusal?: Refusal }
export interface Compaction { throughTurnId: string; sourceTurnId: string; sha256: string;
  text: string }

export interface SessionState {
  /* …every pre-existing field unchanged… */
  activeRequest?: RequestEnvelope;   // NOW: the request that authorized the accepted response
  openTurns: OpenTurn[];             // required
  activeTurnId?: string;
  askLedger: AskEntry[];             // required
  compactions: Compaction[];         // required
  handoff?: { armed: true; throughTurnId?: string };
  chatEpoch: number;                 // required, local only
  epochStartTurn: string;            // required
  lastEventHash: string;
}
```

`openTurns`, `askLedger`, `compactions`, `chatEpoch`, and `epochStartTurn` are **required**, so G1's
loader must supply the legacy defaults (`openTurns` derived one-element array from `activeRequest`
or `[]`; `askLedger`/`compactions` `[]`; `chatEpoch` `1`; `epochStartTurn` `"0001"`) and every
construction site in G1/G5 must initialize them. `exactOptionalPropertyTypes` is on: clear an
optional with `delete`, never `= undefined`.

### G1 · `SessionStorePort` (expected)

```ts
export interface SessionSummary {
  state?: SessionState; sessionId: string; name?: string; loadError?: string;
}
export interface SessionStorePort {
  create(name?: string, source?: SessionState): Promise<SessionState>;
  list(): Promise<SessionState[]>;
  summaries(): Promise<SessionSummary[]>;               // NEW: reports load failures
  resolve(query: string): Promise<SessionState>;
  load(id: string, verify?: boolean): Promise<SessionState>;
  acquire(id: string): Promise<string>;                 // CHANGED: returns the lock path
  release(path?: string): Promise<void>;                // CHANGED: release a specific lock
  releaseSync(): void;
  artifact(id: string, name: string, data: string): Promise<void>;
  readArtifact(id: string, name: string): Promise<string>;                       // NEW
  inbox(id: string, name: string, data: string): Promise<void>;                  // NEW
  readEvents(id: string, afterHash?: string, limit?: number): Promise<SessionEvent[]>;  // NEW
  commit(state: SessionState, event: Record<string, unknown>): Promise<void>;
}
export interface CreateWebilotOptions { skillRoots?: string[]; open?: boolean }   // infra
```

### G2 · `packages/core/src/handoff.ts` (expected)

```ts
export interface HandoffInput {
  sessionId: string; throughTurnId: string;
  events: SessionEvent[]; compactions: Compaction[];
  task: string; selections: SourceSelection[]; skills: string[];
}
export interface HandoffItem { content: string; estimatedTokens: number; detailLevel: 1 | 2 | 3 | 4 }
export function renderHandoff(input: HandoffInput, budgetTokens: number): HandoffItem;
export function handoffContextItem(item: HandoffItem, sessionId: string, throughTurnId: string,
  index: number): ContextItem;   // kind "evidence", priority 95, label `handoff:<sid8>@<turnId>`
```

Pure; no port, no I/O — the engine reads events and artifacts and passes them in. Levels shrink
whole: 1 per-turn detail with quoted compactions, 2 per-turn one-liners, 3 task history + applied
paths + selections + skills, 4 one line. Never emits a cut item.

### G2 · `packages/core/src/ask-policy.ts` (expected)

```ts
export interface AskResolution {
  entry: AskEntry;                      // id `<turnId>.<actionIndex>.<askIndex>`, status pending|refused
  selection?: SourceSelection;          // file asks only, for grantAsk
  query?: { query: string; scope?: string };   // search asks only
}
export function askId(turnId: string, actionIndex: number, askIndex: number): string;
export function normalizeAsk(ask: ContextAsk): { ask: "file"; path: string; start?: number;
  end?: number | null; reason: string } | { ask: "search"; query: string; scope?: string; reason: string };
export function resolveContextAsks(turnId: string, actionIndex: number,
  action: RequestContextAction, selections: SourceSelection[]): AskResolution[];
export function resolveCommandAsk(turnId: string, actionIndex: number,
  action: RequestCommandAction): AskResolution;
export function refusalItem(ledger: AskEntry[], index: number): ContextItem | undefined;
  // kind "evidence", priority 80, label `asks:<turnId>`; refusals only, carried for session life
export function validateCoveredTurns(claimed: string[], supplied: string[]): string | undefined;
  // returns an error sentence naming the first unsupplied turn, or undefined
```

A glob in a `file` path refuses `unsafe_path`; an already-selected target refuses `duplicate`; a
model-supplied ask identifier is ignored. Grants are not carried past the turn that supplied them.

### G2 · `packages/core/src/command-policy.ts` (expected)

```ts
export interface CommandAllowlist { [repositoryRoot: string]: string[][] }   // argv prefixes
export interface CommandDecision { allowed: boolean; reason?: string; program?: string }
export function inspectArgv(argv: string[]): CommandDecision;
  // rejects argv[0] with "/", "\\", "..", or an absolute path, and the always-forbidden set
export function isOffered(argv: string[], allowlist: string[][]): boolean;   // prefix match
export function commandEnv(base: NodeJS.ProcessEnv): Record<string, string>; // PATH HOME LANG TZ only
export const COMMAND_LIMITS: { maxBytes: 65536; timeoutMs: 120000 };
export function commandsPolicyItem(allowlist: string[][], index: number): ContextItem | undefined;
  // kind "instruction", priority 100, label "policy:commands"
```

Approval is never persisted; the allowlist decides what may be *offered*, never what runs.
`forbiddenActions` advertises `execute_commands_locally`, not `execute_commands`, once a non-empty
allowlist exists.

### G3 · repository and process ports (expected)

```ts
export interface SearchHit { path: string; line: number; excerpt: string }   // excerpt capped 200 bytes
export interface RepositoryPort {
  /* …existing members… */
  listFiles(root: string): Promise<string[]>;                                  // git ls-files -co --exclude-standard
  searchFixed(root: string, query: string, scope?: string): Promise<SearchHit[]>;  // git grep -nF, 50 hits
}
export interface ProcessPort {
  run(root: string, argv: string[], env: Record<string, string>, timeoutMs: number,
    maxBytes: number): Promise<ProcessResult & { truncated: boolean; durationMs: number }>;
}
```
