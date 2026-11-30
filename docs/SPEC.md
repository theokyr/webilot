# Webilot Reimplementation Specification

## 1. Purpose And Scope

This document specifies Webilot closely enough for an independent implementation to reproduce its observable behavior, trust boundaries, durable state, and operator workflow. It inventories the recovered design while separating required behavior from replaceable implementation choices.

Webilot is a local-first operator harness for AI products that provide a web chat but no dependable agent API. The web chat is an untrusted inference transport. The local harness remains authoritative for repository and source context, prompt construction, token budgets, session and turn identity, request and response validation, durable evidence, patch authorization, Git validation, and explicit patch application.

The model may reason, request more context, ask for a command the operator may choose to run, propose patches, summarize the session, suggest commands, and return notes. It never receives direct filesystem, process, Git, clipboard, or session-store authority from the protocol. Suggested commands are data and are never executed automatically, and a requested command runs only after a fresh operator approval under §6.5.

This specification describes the `webilot/1` wire protocol. Canonical wire examples are in [PROTOCOL.md](PROTOCOL.md); rationale and dependency boundaries are in [ARCHITECTURE.md](ARCHITECTURE.md). If the documents conflict, preserve the strictest safety invariant and reconcile them before changing behavior.

## 2. Conformance Language

The words MUST, MUST NOT, SHOULD, SHOULD NOT, and MAY are normative.

A conforming reimplementation MUST preserve:

- the `webilot/1` request and response schemas;
- binding of every response to exactly one of the session's open turns by turn ID, with any session ID or request digest it carries required to agree;
- strict unknown-field rejection;
- raw inbound evidence before parsing or repair;
- conservative, enumerated transport repair;
- whole-item context budgeting;
- source selection as the record of what the model was shown, with changes to unselected paths flagged rather than silent;
- one harness-rendered diff per response, validated by path policy and `git apply --check` before response activation;
- explicit operator action before patch application;
- retryability of every open turn after a rejected response;
- append-only event evidence and an atomically replaced state projection;
- no implicit session resumption; a session is created or resumed only by an explicit operator action or an explicit named flag;
- re-copying an open request MUST NOT allocate a turn;
- raw inbound evidence MUST be persisted before turn binding is attempted;
- no local command execution without a per-invocation, non-persistable operator approval of an exact argument vector.

The terminal UI framework, clipboard library, argument parser, token estimator, schema library, and unified-diff parser MAY be replaced if externally visible behavior and safety properties remain equivalent.

## 3. System Boundary

```mermaid
flowchart LR
    Operator --> UI[Operator UI]
    UI --> Engine[Application Engine]
    Engine --> Context[Context And Skills]
    Engine --> Budget[Token Budget]
    Engine --> Store[Session Store]
    Engine --> Transport[Clipboard Transport]
    Transport --> Web[Web Copilot]
    Web --> Transport
    Engine --> Parser[Frame, Repair, Schema, Binding]
    Parser --> Policy[Patch Policy]
    Policy --> Git[Git Adapter]
    Git --> Store
```

The dependency direction is inward:

1. `domain` defines schemas and state types and performs no I/O.
2. `core` implements deterministic policy and orchestration through explicit adapters.
3. `infra` implements filesystem context and skills, Git, durable sessions, process, and editor access.
4. `tui` parses interactive commands, invokes the engine, and renders state.
5. `cli` composes adapters and exposes interactive and programmatic modes.
6. `server` exposes the same engine over a loopback HTTP interface, and `web` is the browser client it serves. Neither re-derives a protocol, budget, or patch decision.

Browser automation is not part of version 1. A browser adapter MAY replace clipboard exchange later, but MUST NOT weaken framing, parsing, identity binding, persistence, or patch policy.

## 4. Runtime And Distribution

The recovered reference design uses:

- Node.js 22 or newer;
- ESM TypeScript targeting ES2022 with NodeNext module resolution;
- strict typing, including `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`;
- Ink and React for the persistent terminal UI;
- Zod for strict runtime schemas;
- `gpt-tokenizer` for approximate token counts;
- `parse-diff` for unified-diff inspection;
- `clipboardy` for clipboard exchange;
- `meow` for CLI parsing.

The installed command is `webilot [repository]`; an omitted repository MUST resolve to the current working directory. Startup MUST inspect the repository. An interactive or programmatic invocation MUST create a fresh durable session unless `--resume <name-or-id>` explicitly names an existing one. A long-lived adapter MAY defer session creation until an explicit operator action, and MUST NOT create a session merely by starting. Without `--task` it enters the TUI. With `--task` it emits a complete request on stdout; `--response <file|->` additionally imports and validates response text in the same process. The application service MUST expose build, receive, check, and explicit apply to non-terminal consumers.

Editor integrations MUST invoke that application service rather than automate an interactive terminal. They MAY provide native clipboard and review UI, but raw-response persistence, parsing, identity binding, patch validation, and activation MUST remain owned by the shared engine. Applying a patch MUST still require an explicit operator action after the complete patch has been made available for review.

A local web adapter is an ordinary adapter under the same rule, and it also serves an interface reachable by any local process and by any page the operator's browser has open. It MUST bind an explicit loopback address rather than a wildcard or default one; it MUST reject a request whose `Host` header is not the loopback authority it is serving, which is the control that survives DNS rebinding; it MUST require a per-process bearer token on every route except the inert bootstrap document; and it MUST NOT authenticate with cookies, because ambient authority reintroduces cross-site request forgery. It MUST NOT create a session merely by starting, and it holds at most one locked session per process.

## 5. Domain Model

### 5.1 Session State

A session has an immutable protocol ID and MAY have a mutable local name. State includes at least:

- repository identity and storage location;
- task and acceptance criteria;
- an editable optional thin system prompt;
- selected prompt template;
- selected source ranges;
- selected repository skills;
- most recent included and omitted context projection;
- the next turn identity;
- the set of open turns: built, unanswered, undiscarded requests, each carrying its turn ID, request digest, build time, attempt count, and an optional operator destination label;
- the turn a copy or build defaults to, if any;
- the request that authorized the accepted response, and its digest;
- active accepted response, if any;
- the ask ledger, recorded compactions, and handoff arming;
- the most recent refusal diagnostic, if any, and the turn it belongs to;
- local chat-epoch metadata;
- patch-check and apply results needed for rendering;
- timestamps and supported schema-version metadata.

`openTurns` MUST be bounded by a configured cap. Exceeding it MUST evict the oldest open turn with an explicit `turn_expired` event and an operator-visible warning; it MUST NOT evict silently. A turn identifier consumed by an open, discarded, or expired turn MUST NOT be reused.

`openTurns`, the ask ledger, recorded compactions, and chat-epoch metadata MUST survive task, criteria, system-prompt, template, selection, and skill changes. Only the packing projection and the accepted response, patch, and patch review are invalidated by such a change.

Source selections are the staging area for the next message, and a successful build consumes them: after the request artifact and its `request_built` event are recorded, the selections MUST be cleared with their own `context_consumed` event naming the turn and the consumed labels. Consumption is not a selection change in the sense above — it MUST NOT invalidate the projection the build just wrote — and it MUST NOT depend on the status of any later reply: the persisted request, not the staging area, authorizes that turn's patches and re-copies. Skill selections, template, task, and system prompt persist across builds. A compaction build packs turn history instead of source and MUST consume nothing.

Consumption spends bytes, not authority. The chat that received a request still holds every source item it carried, so each path a build packed as source MUST be recorded in the session's `chatPaths` with the turn that sent it, and every later request of the same chat epoch MUST list those paths in `allowedPaths` without resending their content. Arming a handoff starts a new chat that holds none of them and MUST clear `chatPaths`. Projections written before `chatPaths` existed load with none.

`activeRequest` names the request that authorized the currently accepted response and patch. It is not the outstanding request; outstanding requests are enumerated by `openTurns`.

Chat-epoch metadata is local operator affordance. It MUST NOT enter a protocol envelope, for the same reason a local session name MUST NOT.

Local session names MUST NOT enter protocol envelopes or replace the immutable session ID. A process MUST NOT implicitly resume a prior session; `--session` names the fresh session, and resuming an existing one requires an explicit operator action or the explicit `--resume` flag.

Copying a session MUST allocate a new protocol ID and copy task, acceptance criteria, system prompt, template, source selections, and skill selections. It MUST NOT copy active request or response envelopes, packed-context projections, open turns, ask ledger, compactions, or turn artifacts. The copy starts at turn `0001` and records its source session in an event.

Copying a session discards history by design and is not the mechanism for continuing work in a new web chat. Continuing in a new chat MUST retain the same session identity and MUST use a handoff context item.

### 5.2 Context Items

Context items have a request-local ID, kind, human-readable label, complete content, priority, and estimated token count. Supported kinds are instruction, source, and evidence. Only source items MAY contribute to `constraints.allowedPaths`; instruction and evidence items MUST NOT authorize any path. Items MUST be packed whole or omitted whole.

An implementation MAY designate specific generated items as required for a build. Required-ness is a local build property and MUST NOT appear as an envelope field. If a required item does not fit the budget, request construction MUST fail with an operator-visible list; it MUST NOT proceed with a partial or absent item.

A source selection identifies a safe repository-relative path and either the whole file, one line, a closed inclusive range, or an open-ended range. An open-ended selection MUST remain open in durable state so a later build observes the then-current EOF.

Source context reaching EOF MUST encode whether the file has a final newline using out-of-band sentinel metadata. The sentinel is part of request context but not source file content.

### 5.3 Session Events

Every meaningful state transition and external process result MUST append a typed event. Recoverable event categories include session creation, naming, copying and switching; task, criteria, system-prompt, and template changes; context and skill additions/removals; request construction and context consumption; request re-copy and outbound disclosure; turn discard, expiry, and labelling; candidate receipt prior to binding; raw response receipt; repair; rejection or acceptance; ask resolution, grant, and refusal; command approval and execution; compaction acceptance; handoff inclusion; chat port; continuation clearing; patch check; and patch application.

A rejection event MUST record the refusing stage and the enumerated error codes alongside its human-readable sentence, so the event log explains a refusal without re-parsing prose. Disclosing a rejection notice to the operator MUST append its own event, as an outbound request re-copy does.

Events MUST retain enough identity and diagnostic information to explain what happened without trusting the mutable projection. Secrets and unnecessary full duplicates SHOULD NOT be added to events when an immutable turn artifact already holds the evidence.

### 5.4 Imported Sessions

A session MAY be created by converting another harness's persisted conversation (for example a GitHub Copilot Chat session recorded by VS Code). Conversion is best-effort and split across the dependency boundary: a harness-specific source adapter in infra reads the foreign storage and reduces each conversation to a neutral model of operator text, convertible prose, and named omissions; shared core logic converts that neutral model and persists it, so supporting a further harness adds only a source adapter.

An imported session MUST record provenance: the source-harness identifier, the source conversation identifier, the file it was read from, and the import time, plus the source title and source creation time when the source held them. The pair of harness and source-conversation identifiers is the import identity: an import run MUST skip a conversation whose identity is already recorded on a loadable session for the repository, so re-running an import converges instead of duplicating. Projections written before provenance existed load with no provenance; a present-but-malformed provenance MUST fail loading.

Imported turns MUST be honest records rather than protocol replays. Each converted exchange persists a request artifact whose digest is computed over the artifact actually written, and, when the source held a response, a response artifact whose prose is carried in note actions; both MUST validate against the strict envelope schemas before being persisted. Content the source kept opaque or that does not convert — reasoning traces, tool internals, file-edit groups, images — MUST be either dropped (pure progress plumbing) or represented by a short note naming what was omitted; it MUST NOT be reconstructed or guessed at. Response parts of a kind the reader does not recognize MUST surface as a named omission rather than being silently dropped.

Every event an import appends MUST be distinguishable from live protocol traffic (an explicit marker on the synthesized `request_built` and `response_accepted` events), and event timestamps remain the import time: when the source recorded its own times they are carried as separate source-timestamp fields, never substituted into the event clock. An imported session finishes with no open turns, a next-turn counter one past its last converted exchange, and the source title (de-duplicated locally when it collides) as its local name. Conversations attributable to no repository — an unmatched or absent workspace record — MUST NOT be imported into one, and an empty source conversation MUST NOT create a session.

## 6. Wire Protocol

### 6.1 General Rules

Envelopes use JSON and the literal protocol identifier `webilot/1`. Runtime schemas MUST reject unknown keys. Response actions MUST be a discriminated union. No conversational prose is allowed around a framed response.

Turn IDs are decimal, strictly sequential within a session, and zero-padded to at least four digits (`0001` through `9999`, then `10000`); they MUST NOT wrap or be reused. Every response MUST exactly repeat one open turn's `sessionId`, `turnId`, and `requestDigest`. A response matching no open turn MUST be rejected without changing any open turn, and the rejection diagnostic MUST enumerate the open turn identifiers.

Binding to an open turn that is not the newest is permitted and MUST be reported as a stale resolution. Every subsequent policy decision for that response — output-token ceiling, allowed paths, file count — MUST be evaluated against that turn's own persisted request, never the newest.

### 6.2 Request Envelope

A request contains:

- `protocol` and `kind: "request"`;
- `sessionId`, `turnId`, and `requestDigest`;
- template text, task, and acceptance criteria;
- repository metadata including root name, branch, and dirty status;
- constraints including maximum files, output-token budget, allowed paths, and forbidden actions;
- packed context items.

The digest MUST be lowercase SHA-256 over the UTF-8 bytes of the request object before `requestDigest` is attached, serialized using the JSON Canonicalization Scheme defined by RFC 8785. Implementations MUST reject strings that cannot be represented as valid Unicode before canonicalization and MUST NOT apply an additional Unicode-normalization transform. The digest is a request correlation and replay-binding value, not a signature or proof that the outbound request was delivered without alteration.

`allowedPaths` MUST derive solely from source the chat was shown: the source selections included in this request, plus the `chatPaths` earlier requests of the same chat epoch carried (§5.1). It records what the model was shown and marks every other changed path as unselected; it MUST NOT be derived by re-parsing any label. Instruction/skill context MUST NOT count as selection. Labels and content MUST use repository-relative paths and MUST NOT disclose the absolute repository root.

When enabled, the system prompt MUST be packed whole as a required priority-100 instruction context item labeled `system:operator`, MUST be covered by `requestDigest`, and MUST NOT authorize a patch path. It MUST be omitted when disabled. The reference default SHOULD remain thin and address transport- and diff-shape mistakes rather than duplicate the task or template. A browser adapter MUST NOT imply that request-level text has provider-granted system-role authority.

An allowed path MUST be taken from the selection that produced the context item. A human-readable label is a display artifact whose `path:range` shape is ambiguous for paths containing a colon; re-parsing one to recover a path can authorize a file the operator never selected.

### 6.3 Response Envelope

A response contains:

- `protocol` and `kind: "response"`;
- `turnId`, naming the turn answered, and optionally `sessionId` and `requestDigest`, which MUST agree with it when present;
- status;
- summary;
- an optional operator-facing `message`;
- a complete action array;
- a nullable continuation.

`message` is model-authored prose addressed to the operator: the sentence that accompanies a question, a caveat, or a hand-back. It MUST be byte-capped, MUST NOT authorize anything, and MUST be rendered as untrusted chat text rather than as a harness statement. `summary` remains the one-line headline; an implementation MUST NOT substitute one for the other.

Recovered action variants are:

- `edit`, containing `type`, `path`, `summary`, and one to fifty `{find, replace}` pairs. Each `find` is text from the current file that MUST occur in it exactly once;
- `write`, containing `type`, `path`, `summary`, and the file's complete new `content`. It creates a file or replaces one whole;
- `delete`, containing `type`, `path`, and `summary`;
- `patch`, containing exactly `type`, `summary`, and `unifiedDiff`. It is accepted for compatibility and read as find/replace pairs (§6.3.1); templates SHOULD teach `edit` instead;
- `request_context`, containing no more than five typed asks. A `file` ask names a path and an optional line range. A `search` ask names a fixed string and an optional scope glob. The legacy untyped `{path, reason}` form remains accepted and MUST be normalized on receipt so previously persisted artifacts remain re-parseable;
- `request_command`, containing an argument vector and a purpose. It carries no execution authority;
- `compaction`, containing a durable session digest and the turn identifiers it claims to cover;
- `suggest_command`, containing a command and purpose but no execution authority;
- `note`, containing a concise finding or explanation under exactly one of `text` or `message`. Both spellings denote the same field; supplying both or neither MUST be invalid, and every reader MUST resolve the body through one accessor rather than assuming a spelling.

A `needs_context` response MUST include a `request_context` or a `request_command` action. A `partial` response MUST have a non-empty continuation string and MAY contain only individually complete actions. After accepting `partial`, the next request built for that session MUST include the continuation verbatim as a complete priority-100 instruction context item labeled `continuation:<prior-turn-id>`; the projection and UI MUST show that it was included. It MUST NOT authorize patch paths. Partial JSON and partial unified diffs are always invalid.

#### 6.3.1 Change Actions

A model is reliable at stating what text should change and unreliable at stating where: hunk counts drift, offsets go stale, and context bytes are re-typed rather than copied. The harness therefore never applies model-written coordinates. Every change action of a response — `edit`, `write`, `delete`, and `patch` — MUST be applied in action order, each to the result of the one before it, to an in-memory copy of the affected files, and the harness MUST render the one unified diff it then validates, reviews, and applies. Nothing in that diff is invented: every added byte comes from the model, and only positions and counts are computed.

An `edit` MUST locate each `find` by the first of these tiers that finds any match: exact text; whole lines ignoring trailing whitespace; whole lines ignoring indentation, re-indenting the replacement by the matched indent; and, only when every line carries one, the same line tiers after removing a numbered-excerpt prefix such as `12 | `. Exactly one match MUST be applied; more than one MUST refuse with `edit.ambiguous` naming the lines; none MUST refuse with `edit.not_found`, which MAY name the most similar region as a pointer. A looser tier MUST NOT override a stricter tier that found several matches. Every non-exact tier used MUST be recorded on the patch review.

A `patch` action MUST be read leniently: header counts are ignored, a hunk's context and removed lines become its `find` and its context and added lines its `replace`, matched as whole lines, and the hunk's old offset is consulted only for a hunk with no old lines. A context line that lost its leading space MAY be read as context, recorded as a repair. A removed line that begins with `--- ` is content unless a `+++ ` header line follows it. Binary, rename, copy, and mode changes remain unsupported.

A file whose line breaks are all CRLF MUST stay CRLF whatever line endings the model used, and a file's final-newline state MUST be preserved unless the change itself replaces the last line.

### 6.4 Model-Initiated Asks

Ask identifiers are assigned by the harness from the accepted envelope's own ordering. A model-supplied identifier MUST be ignored.

Asks MUST be resolved locally at receipt, before the operator is offered a decision. Resolution MUST produce a locally derived display string and a typed refusal for anything unresolvable, and the operator MUST be shown a locally computed token estimate for a `file` ask before granting it. An unresolvable ask MUST become a typed refusal; the harness MUST NOT guess a path. A display string is a rendering and MUST NOT be re-parsed back into a path; a grant MUST re-derive its selection from the persisted response.

A glob MUST NOT appear as a `file` ask path and MUST NOT expand into selections. A conservative repository-relative glob using `*`, `**`, or `?` MAY appear as a `search` scope, because a search returns coordinates rather than content. Search scopes MUST reject absolute paths, traversal, Git pathspec magic, and ambiguous `**` placement before reaching Git.

Search MUST be fixed-string, never regular-expression: a model-supplied pattern is an unreviewable disclosure filter and an unbounded-backtracking hazard. Results MUST be path, line, and a byte-capped excerpt.

Granting a `file` ask MUST proceed through ordinary source selection, so authorization continues to derive only from source the chat was shown (§9). Approving one ask MUST NOT discard the remaining asks of the response that carried them: the ask ledger and the persisted response artifact, not the accepted-response slot, are the authority for resolving them. An ask naming an already-selected item — or an item the bound turn's own request already packed as source, judged by exact generated label so the comparison can only refuse, never authorize — MUST resolve as a duplicate. Two pending asks resolving to one coordinate both grant; the selection exists once, and the second grant is satisfied rather than an error.

An ask is pending only until the conversation moves past it. Building a request MUST mark every still-pending ask `lapsed`, except a search ask whose hits that request carried, which becomes `answered`; accepting a reply to turn N MUST mark every ask still pending from a turn before N `superseded`, while a late reply to an older turn supersedes nothing newer than itself. Lapsed and superseded asks MUST NOT be granted. Refused and lapsed asks are reported to the model exactly once, in the next built request's `asks:<turnId>` evidence item, which explains each outcome (a `duplicate` names the turn whose own context already held it) and is not a required item. The `asks:` item MUST NOT carry a standing prohibition across turns, because a file the model was refused may since have changed.

When an operator grants a `file` ask with coordinates other than the ask named, or a range is fitted to the file's end, the next request MUST carry an `ask-fitted:<askId>` evidence item saying what was asked and what was attached.

A `file` ask whose line range runs past the end of the file MUST NOT be refused for that alone. The grant MUST attach the part of the range the file has — a range starting inside the file is cut at its last line, and one starting past it slides back, keeping its width, to end at the last line — and MUST record the attached label on the ask entry and the `ask_granted` event. The next built request MUST carry, once, an `ask-fitted:<askId>` evidence item naming what was asked and what was attached, retired like other ask evidence once a built request has packed it; the operator MUST be told the same at grant. The fitted range names only lines the file has, so the attached item carries the EOF marker and authorizes no path beyond the one the ask named. An operator's own explicit coordinate (a picked search hit) is never fitted.

A UI MAY offer granting every pending `file` ask in one operator gesture. Each grant in that gesture MUST proceed through ordinary source selection exactly as an individual grant would, a per-ask local failure MUST skip that ask and be reported rather than abort the rest, and the gesture MUST NOT touch search or command asks, which keep their own explicit flows.

The set of pending asks a client shows MUST be exactly the set a grant-all gesture acts on; with the lifecycle above, that is every pending ask in the ledger, newest turn first. Every surface that renders a pending ask MUST offer at least one real action for it: a `file` ask grants or denies, a `search` ask searches locally or denies, and a `command` ask denies wherever execution or output attachment is unavailable. Rendering a pending ask with no affordance, or an affordance that does not function, is advertising the harness cannot honor. Running a search leaves the ask pending; granting it takes an explicit operator-picked coordinate, and each returned hit SHOULD be offered as one such coordinate. A client MAY run a reply's search asks as soon as it is accepted; it MUST then answer the accept, and publish the state carrying the accepted reply, before any search runs, and run each search as its own queued step that republishes the state, so a later command waits for at most one search. The summary arrives as a notice on the state stream, and a search the operator ran, granted, or denied meanwhile is skipped.

Running a search answers the ask's question even while the ask stays pending, so the hit list MUST persist on the ask entry and MUST be packed into the next built request as a `search:<askId>` evidence item — coordinates and byte-capped excerpts only, never file content, and an empty list packs as an explicit no-match answer. Like command output, a carried hit list MUST be retired once a built request has packed it, and a re-run search replaces the persisted hits and makes them eligible to travel again. The evidence item authorizes no path; reading a hit still takes an ordinary granted selection.

Refusals MUST be carried forward for the life of the session as an evidence item so the model does not re-request them; grants MUST NOT be carried beyond the turn that supplied them.

### 6.5 Command Asks

Webilot provides no sandbox, no container, and no network isolation. Any approved command runs with the operator's own privileges in the repository root and can read the entire repository. The allowlist is the only control. This MUST be stated to the operator.

A command ask MUST carry an argument vector, never a shell string. The harness MUST NOT tokenize a string into an argument vector for execution.

Command execution is disabled by default. When enabled it MUST: pass the vector to a process without shell interpretation; reject an `argv[0]` containing a path separator or `..`, or an absolute path; construct rather than inherit the environment; pin the working directory to the inspected repository root; cap each captured stream by bytes and the whole invocation by wall time; and require a fresh explicit operator approval for every invocation, including a byte-identical repeat. An approval MUST NOT be persisted or reused.

The allowlist MUST live outside the repository, because a repository-controlled allowlist is chosen by whoever wrote the repository. The reference location is `${XDG_CONFIG_HOME:-~/.config}/webilot/commands.json`, keyed by repository root and holding argument-vector prefixes. An entry that the floor policy above would reject MUST NOT become offerable merely by appearing there.

Executing a command MUST invalidate any pending patch review, because validation commands routinely write files and the apply-time fingerprint guarantee of §15 would otherwise degrade to "unchanged since the last time we happened to look".

Command output MAY be truncated at capture with an explicit sentinel recording the truncation. This is a process-capture fact and MUST NOT be confused with budget packing, which never truncates an item.

Attached command output packs as evidence into built requests until one built request actually includes it, and MUST then be retired: the chat that received that request already holds the bytes, and repeating them in every later request only spends the context budget. An output that a build omitted whole for budget MUST remain eligible. Recording fresh output for the same ask — a re-run or a re-attach — MUST make it eligible again. Retirement alters packing only; the ledger entry, its artifacts, and its events remain.

`suggest_command` remains inert in all configurations and MUST NOT become executable.

### 6.6 Handoff And Compaction

A handoff is one generated evidence context item that carries prior-session memory into a new web chat within the same session. Its content MUST derive only from persisted events and turn artifacts, plus model-authored compaction text quoted and attributed to its source turn and content digest. It MUST NOT contain unified-diff content. It MUST NOT authorize a path.

When the budget cannot accommodate the handoff at full detail, the generator MUST emit a coarser but complete rendering. It MUST NOT emit a cut item.

A compaction is an ordinary turn built from a dedicated template whose `allowedPaths` is empty. The response's claimed `coveredTurns` MUST be validated against the turn-history items the harness actually packed; a claim naming an unsupplied turn MUST reject the response. Compaction text is stored quoted and attributed and MUST NOT be treated as authorizing anything.

Including a handoff is an outbound disclosure of prior task text, notes, and paths to a chat that never saw them. The disclosure warning of §16 MUST state that this is a re-disclosure to a different conversation.

### 6.7 Rejection Envelope

A refused candidate leaves every open turn unchanged, so the harness MAY state the refusal in the protocol's own language and let the same turn be answered again. A rejection is harness-authored; a model MUST NOT emit one and an implementation MUST NOT accept one as a response.

A rejection contains:

- `protocol` and `kind: "rejection"`;
- the session identity;
- the turn identity that stayed open, or `null` for both `turnId` and `requestDigest` when nothing bound;
- the refusing `stage`, drawn from the pipeline of §12.4;
- a non-empty `errors` array;
- the turns that can still be answered;
- a `retry` sentence stating that the named turn is still open and one corrected response is expected.

Each error carries an enumerated `code`, the harness's own sentence, optional locally derived `detail`, and a possibly empty `suggestions` array. Codes MUST be enumerated by the specification and additive within `webilot/1`, so a reader branches on the code rather than parsing the message. Every stage MUST have at least one code, including the stage that reports a local harness failure, which MUST be distinguishable from a failure the model is being asked to correct.

A suggestion MUST be derived from what the harness already holds: the digest it recorded, the paths it authorized, the line counts a hunk header declared, the coordinates Git reported, the turn history it packed. When no such derivation exists, `suggestions` MUST be empty; an implementation MUST NOT pad it with a guess, and MUST NOT present a guess as a locally verified fact. A suggestion is advice and MUST NOT grant a path, open a turn, relax a constraint, or reduce the scrutiny applied to the corrected response.

A rejection MUST NOT disclose repository content beyond what the turn it names already disclosed, and it MUST NOT be transmitted by the harness. An implementation SHOULD place the notice on the local clipboard as part of reporting the refusal, so recovering from one is a single gesture; transmitting it remains the operator's act of pasting, and each disclosure MUST append its own event. A clipboard failure MUST be reported and MUST leave the notice retrievable by an explicit command.

The most recent refusal MUST also be carried by the next request the session builds, as a `rejection:<turnId>` evidence item, so a model that never received the notice still learns what was refused. The item MUST name the turn being built as the one to answer, so a model does not replay the refused turn's identity from inside a newer message. It is carried once: the build records `carriedIn` and later builds omit it. It MUST NOT authorize any path, and the stored refusal MUST be cleared when any reply is accepted, or when its turn is discarded or expires.

A `edit.not_found` on a file the bound turn's own request carried as source MUST advise copying from that item, never asking for the file, because such an ask resolves as a duplicate (§6.4).

A candidate byte-identical to the raw text of the reply already accepted for the turn it names is a duplicate submission, not a refusal. It MUST still leave its inbox artifact and receipt, MUST be recorded as `candidate_duplicate`, and MUST NOT store a rejection, alter any turn, or place anything on the clipboard.

## 7. Templates And Tasks

The reference workflow exposes `implement`, `investigate`, `explain`, `repair-patch`, `review`, and `compact` templates. A template supplies stable behavioral instructions while the task and acceptance criteria describe the current goal. The `compact` template is the dedicated compaction template of §6.6: it packs turn history instead of source selections, so its `allowedPaths` is empty and it authorizes nothing.

Changing task, criteria, system prompt, template, source selection, or skill selection after a request is built MUST invalidate the previous packing projection and the accepted response, patch, and patch review. It MUST NOT discard open turns. Building, rather than merely receiving, allocates the next turn and consumes the staged source selections per §5.1. Re-copying an already-built request MUST NOT allocate a turn and MUST NOT consume anything.

Changing the task MUST clear any carried continuation, because a continuation written for an abandoned task would otherwise ride into an unrelated request.

The task is the session's standing goal; it is not the chat's last message. A client's composer sets the task only while none is set. After that, typed text is the operator's message for the next turn only: it MUST be packed as a required priority-100 instruction item labelled `operator:<turnId>`, MUST NOT replace the task, and MUST NOT be carried into a later request. The task is replaced only by an explicit task-editing gesture, which records the turn it was set for (`taskSetAt`).

Every request after the first of a chat epoch MUST carry a required `session:<turnId>` evidence item, derived from the event log, that names the turn to answer, says whether the task changed with this message or is carried from an earlier one, reports the last accepted reply's status and whether its patch was applied, and lists the `chatPaths` editable without their content.

A send gesture MUST NOT change the session before the operator confirms it: the confirmation is computed from a preview of the draft, a cancelled confirmation leaves the task, the accepted patch, and every selection untouched, and the confirmation carries the previewed `requestDigest` as a token. A build given that token MUST refuse, before writing or allocating anything, if the request it would produce has a different digest. An apply confirmation likewise carries the digest of the patch it showed and MUST refuse a different held patch. An apply whose review the worktree has moved past MUST re-run the check before asking for confirmation and say so, rather than refusing with no remedy.

Short task text can be set directly in the terminal. Long task editing MAY use `$VISUAL` and then `$EDITOR`. An editor failure MUST be reported and recorded without corrupting the previous task.

## 8. Source Context

### 8.1 Selection And Path Safety

Selection MUST accept repository-relative paths only after normalization. It MUST reject absolute paths, empty paths, traversal outside the repository, unsafe or ambiguous normalized forms, directories where a file is required, and files that cannot be read safely.

Symlink or canonical-path handling MUST ensure that an apparently in-repository path cannot disclose content outside the repository. Display and protocol labels MUST remain repository-relative.

### 8.1.1 External References

An operator-attached absolute path outside the anchored repository — a plain folder or another Git repository — MUST NOT be refused and MUST NOT become a selection. It is held as a reference keyed by its canonical absolute path, packed whole (or as its exact range, with the same line and final-newline rules as source) as an `evidence` item labelled `reference:<path>`, and MUST NOT appear in `allowedPaths`, so a change to it is refused like any other out-of-root path. A reference that does not fit the budget fails the build rather than being dropped. A folder expands to Git's own listing inside a working tree, or otherwise to a walk that skips hidden entries, symbolic links, and generated directories, and is refused above 2,000 files. References are spent by a build exactly like selections. Projections written before references existed load with none.

### 8.2 Line Rules

Line numbers are one-based and ranges are inclusive. Start MUST be positive; a closed end MUST not precede start. A selection beginning beyond EOF MUST fail. Closed ranges MAY be clipped only if the reference behavior explicitly reports that behavior; implementations SHOULD instead reject misleading ranges. A granted `file` ask is the one such reported clipping (see the ask rules); an operator's own selection is never clipped. Open-ended ranges end at current EOF whenever a request is built.

Final-newline presence MUST be preserved for any context reaching EOF. This is necessary because Git patch matching distinguishes files ending with and without a newline.

Interactive source previews MUST be bounded independently from selected source packing so a large file cannot force an unbounded browser response or DOM. The reference Web UI refuses previews larger than 1 MiB and renders at most the first 2,000 numbered lines, while retaining the exact coordinates of every displayed line.

### 8.3 Selection Lifecycle

Selections are durable and ordered. Several selections MAY name disjoint or overlapping regions of the same file; each remains a separate whole context item, while that file contributes only one entry to `allowedPaths`. Operators MAY remove one by its displayed index or exact path. Repeated selection of an identical item SHOULD be rejected or deduplicated deterministically. Changes MUST invalidate prior included/omitted projections.

### 8.4 Repository Inventory

The repository browser and fixed-string search MUST honor the repository's standard Git ignore sources, including nested `.gitignore` files, `.git/info/exclude`, and the configured global excludes. A tracked path that matches those rules is not indexable by default. Directory components named `node_modules`, `bin`, or `obj`, compared case-insensitively, MUST never be indexed or searched even when tracked or not ignored. Similar names such as `binary`, `object`, or `node_modules-old` remain ordinary paths.

Inventory filtering is discoverability policy, not path authorization. An operator MAY still explicitly select a safe ignored or generated file by exact repository-relative path. Such a selection goes through the normal canonical-path and source-content checks and authorizes only that exact selected path.

## 9. Repository Skills

Skills are discovered from `.github/skills/<name>/SKILL.md` and explicitly configured roots using the same `<name>/SKILL.md` shape. Names resolve case-insensitively across all roots. Duplicate or ambiguous names MUST be rejected.

Selections are durable and copied with task, template, and source context. At request build time, each selected skill file is loaded afresh and converted to one complete priority-100 instruction item labeled `skill:<name>`. This makes repository edits visible on the next turn without storing the Markdown in session state.

Skills remain subject to whole-item budget omission. They MUST NOT enter `allowedPaths`; selecting a skill does not authorize the model to patch it. A selected skill MAY be omitted with an explicit projection warning, but source context selected for patch authorization MUST NOT be silently omitted.

## 10. Token Budgeting

The configured context capacity is allocated in this order:

1. Reserve maximum response tokens.
2. Reserve protocol and template overhead.
3. Include task and acceptance criteria.
4. Consider selected skills and explicit source context in priority order.
5. Include a whole item if it fits; otherwise record it as omitted.

The packer MUST NOT cut an item, envelope, source excerpt, or skill to fit. Every adapter, including non-interactive ones, MUST surface the omission list; a programmatic caller emitting only the request on standard output MUST report omissions on standard error. Token counts are estimates and MUST be presented as estimates. Included and omitted projections MUST be visible before transport. If any selected source item does not fit, request construction MUST fail with an operator-visible list of those selections; it MUST NOT silently narrow `allowedPaths`. If a required generated item — an armed handoff, the operator message, the session orientation, or a carried rejection — does not fit, request construction MUST fail for the same reason and with the same visibility. Omitted instruction or skill items MUST produce a prominent warning requiring explicit operator confirmation before clipboard transport. Budget failure MUST not produce malformed or misleading envelopes.

Item priorities are:

| Priority | Items |
| --- | --- |
| 100 | the system prompt, the operator message, selected skills, a carried continuation, the command policy statement |
| 95 | an armed handoff, the session orientation |
| 92 | a carried rejection |
| 90 | selected source context, packed turn history |
| 80 | the once-only ask-outcome report, fitted-ask notices, search hits, attached command output |

## 11. Request Construction

Building a request MUST:

1. Reinspect relevant repository state.
2. Load current source selections and selected skills.
3. Create complete labeled context items with EOF metadata where required.
4. Generate the derived items — an armed handoff, the carried refusal ledger, attached command output not yet carried by a built request, the command policy statement, and packed turn history for a compaction build — and mark the required ones for this build.
5. Pack items under the configured budget and fail if a required or selected source item was omitted.
6. Derive allowed patch paths from included source selections only.
7. Allocate the next turn ID.
8. Canonicalize the digest-less request using RFC 8785 and calculate its digest.
9. Persist the request artifact, then evict past the open-turn cap, record the new open turn, retire the command evidence this request included, and advance the turn counter, before offering the bytes for transport.
10. Append a request-built event and update the atomic projection.

The persisted request and the exact bytes copied to the clipboard MUST be the same compact JSON serialization, without insignificant whitespace. This keeps the token-metered outbound envelope small without creating a browser-only representation. Clipboard failure MUST leave durable request identity intact and report the failure.

Re-copying a persisted open request MUST NOT execute this procedure. It MUST read the persisted artifact, recompute its canonical digest, and refuse to offer bytes whose recomputed digest does not equal the digest the artifact carries or, while the turn is still open, the digest recorded for that turn.

A preview of the packing projection MAY be produced by the same packing path without allocating a turn, computing a digest, writing an artifact, or appending an event. A preview MUST NOT be offered as copyable request bytes.

## 12. Response Transport And Parsing

### 12.1 Raw Preservation

Inbound text MUST be saved verbatim under a binding-independent name derived from its own content digest and receipt time, and a receipt event MUST be appended, before any decoding, repair, JSON parse, validation, turn binding, or normalization is attempted. This MUST happen even when no turn can be identified, so a candidate arriving against no open turn still leaves evidence.

On acceptance the raw candidate MUST additionally be recorded under the resolved turn's artifact name. Every attempt retains its own raw bytes; a retry MUST NOT erase an earlier attempt's evidence.

### 12.2 Frame Decoding

The decoder MUST accept either one raw JSON object or exactly one Markdown block whose opener is `````json`` and closer is ``````, each on its own line, with only the JSON object inside. It MUST reject surrounding prose, wrong or missing language labels, nested fences, multiple blocks, and trailing content. Whitespace surrounding either frame carries no content and MUST be tolerated, because copying rendered content routinely appends a trailing newline. A raw JSON frame MAY contain backticks inside its JSON strings.

Recognizing raw JSON or removing the exact outer Markdown frame is deterministic decoding, not transport repair.

### 12.3 Conservative Repair

After frame decoding and before JSON parsing, the implementation MAY remove only enumerated transport-added escapes observed in the recovered design:

- an unescaped backslash immediately before an array bracket outside a JSON string;
- an unescaped backslash immediately before a backtick inside a JSON string.

A backslash that is itself the payload of a preceding escape MUST NOT be removed. `"\\` followed by a backtick is a valid string containing a backslash and a backtick, not transport corruption, and rewriting it destroys a well-formed candidate.

Repair MUST be lexical and context-aware. It MUST NOT generally rewrite escapes, add required fields, close strings/arrays/objects, alter values or identity, infer actions, synthesize patches, or repair truncation.

When a candidate changes, the repaired text MUST be saved separately and each repair code and count MUST be recorded. The repaired candidate receives no reduced scrutiny.

If frame decoding succeeds but parsing fails, diagnostics MUST report counts and positions for recognized repair patterns and for backslash-before-delimiter near misses outside the allowlist, without modifying those near misses. Repair codes MUST identify the measured transport mutation they address and be covered by fixtures retaining representative raw candidates.

### 12.4 Validation Pipeline

The engine MUST validate in this order:

1. Preserve raw input under its binding-independent name and append the receipt event.
2. Decode the exact raw or fenced frame.
3. Apply only allowed transport repairs and preserve the repaired candidate.
4. Parse JSON.
5. Bind to exactly one open turn: the one the candidate's `turnId` names, or, when it names none, the only open turn. A session ID or request digest that is present MUST agree; a digest MAY be abbreviated to eight or more hexadecimal characters. The bound turn's own identity then replaces whatever the candidate carried, so the stored response is always fully identified.
6. Load that turn's persisted request, recompute its canonical digest, and evaluate every subsequent constraint against it.
7. Estimate the candidate's size against that request's `maxOutputTokens` using the configured estimator. An overrun MUST be reported to the operator and recorded in the evidence log; it MUST NOT refuse the candidate.
8. Validate the strict response schema, including status/action relationships.
9. Apply change actions in order to an in-memory copy and render the combined diff (§6.3.1).
10. Enforce path refusal and file-count policy, and record which paths no selection named.
11. Run Git's non-mutating apply check on the rendered diff.
12. Resolve context and command asks locally and record their dispositions.
13. Validate any compaction action's `coveredTurns` against the turn history actually supplied to that turn.
14. Persist parsed response and patch artifacts as active only if every stage passes.

Binding MAY precede schema validation, because it compares three untrusted strings against values the harness already holds and it identifies the request whose ceilings the rest of the pipeline must use. An implementation that binds first MUST treat every other field of the unvalidated candidate as meaningless until the schema has accepted it.

Acceptance is atomic. Any failure MUST record a rejection and leave every open turn retryable with its own identity, and MUST NOT advance the turn counter. A previously accepted response MUST NOT be replaced by a failed candidate.

Every stage of this pipeline MUST refuse with a structured diagnostic as specified in §19, produced at the point of refusal. A later layer MUST NOT reconstruct the failing stage, the cause, or the correction by matching the diagnostic's prose.

## 13. Patch Policy

The diff the policy judges is the one the harness rendered (§6.3.1). Every path MUST normalize to a repository-relative path. The policy MUST reject, with `patch.path_refused` where the path is the cause:

- absolute paths, traversal, unsafe normalization, and paths reached through a symbolic link or resolving outside the repository;
- any path with a `.git` component;
- paths in generated directories, and paths the repository ignores;
- symbolic links and anything that is not a regular UTF-8 text file;
- more distinct files than `maxFiles`;
- unsupported binary, rename, copy, or mode operations;
- a rendered diff that fails `git apply --check`.

A path no source selection named is NOT refused. Selection records what the operator showed the model; it does not gate what may change. Such a path MUST be listed as `unselected` on the patch review and surfaced as a warning on receipt and in every review surface, and applying it still requires the explicit operator action of §14. Creating and deleting files is allowed on the same terms. Whitespace the change introduces MUST be reported on the review, not refused: a CR is trailing whitespace to Git, so refusing it would refuse every edit to a CRLF file.

Each refusal MUST carry its own enumerated code and the locally derived facts behind it — the path and reason, the file count and its limit, the closest region for a find that did not match, the Git coordinates — so the refusal is actionable without re-reading the diff.

All patch actions in one response are one policy unit. File counts MUST be based on distinct affected paths parsed from the combined diff, not the model's summary. A valid policy check is non-mutating.

The combined UTF-8 patch payload MUST NOT exceed 131,072 bytes. This ceiling is an acceptance limit, not an advisory hint. The request's `maxOutputTokens` is the opposite: it states the budget the model is asked to aim for, and an answer that exceeds it is accepted with a warning rather than refused. The inference tokens are spent before the candidate reaches the harness, so discarding a complete and otherwise valid response to demand a shorter rewrite costs the operator a turn and protects nothing. The UI MUST render the complete combined diff, its affected paths, byte size, and additions/deletions before enabling `/apply`; it MUST clearly distinguish model summaries from locally parsed facts. Policy and Git checks establish framing, authorization, and applicability only. They do not establish that code is benign or correct, and operator review remains the content-safety gate.

Patch application MUST occur only after explicit operator `/apply` intent following presentation of that review and MUST use Git, not a fuzzy search-and-replace fallback. The result, standard output, standard error, and exit status SHOULD be recorded. Webilot MUST NOT restore, reset, or stash unrelated dirty changes.

## 14. Durable Storage

Each session directory contains an atomic state projection, append-only JSON Lines events, an `inbox` directory of raw candidates named before any binding is attempted, and a `turns` directory of per-turn artifacts. Recoverable artifact names follow:

```text
state.json
events.jsonl
inbox/<receipt-time>_<candidate-sha8>.raw.txt
turns/0001_request.json
turns/0001_response.raw.txt
turns/0001_response.repaired.txt
turns/0001_response.json
turns/0001_patch.diff
turns/0001_rejection.json
turns/0001_compaction.json
turns/0001_command_0.json
turns/0001_command_0.stdout.txt
turns/0001_command_0.stderr.txt
```

The `inbox` directory holds the operator's raw bytes and nothing the harness authored; a refusal diagnostic is a turn artifact, written under the bound turn or under `unbound_rejection.json` when nothing bound. It is the latest diagnostic in full, because every refusal is already enumerated in the event log with its stage and codes and every candidate's own bytes are already retained.

An `inbox` name MUST be derivable from the candidate bytes and the clock alone, so a candidate that binds to no turn is still retained, and MUST be a legal plain filename on every supported platform. A command artifact's index is the action index of the ask that produced it, so two command asks in one turn cannot overwrite each other's captured output.

State replacement MUST be atomic, normally by writing a sibling temporary file and renaming it. Event appends MUST produce one valid JSON object per line. Artifact writes SHOULD be durable before the projection claims the corresponding active state.

Each event MUST contain `previousHash` and `eventHash`. The first event uses 64 lowercase zeroes as `previousHash`; each later event repeats the preceding `eventHash`. `eventHash` is lowercase SHA-256 over the RFC 8785 canonical UTF-8 serialization of the complete event excluding `eventHash`. State MUST record the last incorporated event hash. Startup MUST verify the chain and that the projection's hash names an event in the verified chain. A malformed chain, trailing partial event, projection mismatch, or projection ahead of verified evidence MUST stop mutable session operations and present recovery diagnostics; it MUST NOT be silently trusted or rewritten. Events and artifacts MUST remain append-only evidence. Implementations MAY archive only complete, verified, closed sessions, retaining a signed-off manifest with the first and last hashes; active-session **evidence-log** compaction is outside version 1. The model-authored session compaction of §6.6 is a context-budget device and removes no evidence.

Before reading or mutating a session, a process MUST acquire an exclusive single-writer lock scoped to its session directory. Lock acquisition MUST be atomic, lock ownership MUST be diagnosable, and a live owner's lock MUST NOT be stolen. Stale-lock recovery MUST require an explicit operator action. Read-only session listing MAY proceed without the lock.

Stale-lock recovery MAY be offered as an operator action in an adapter rather than only as a manual filesystem operation. Such an action MUST refuse a lock the acting process itself holds, MUST NOT open, resume, or otherwise alter the session it unlocks, and MUST present the recorded owner before it acts. Where the implementation can establish whether the recorded owner is still running — that is, where the lock names the same host and a process identifier — it MUST report that finding; where it cannot, it MUST say so rather than present silence as reassurance, because process identifiers are reused and a lock recorded on another machine is not observable at all.

A lock MUST be acquired for a target session before the lock on a current session is released, so a failed resume cannot leave a process writing to an unlocked session. Session creation MUST NOT acquire a second lock while one is held.

Because stale-lock recovery is deliberately manual, an implementation MUST release the lock on every ordinary exit path, including end of input, an unhandled error, and termination signals. Ending a terminal session with end-of-file is ordinary operator behavior and MUST NOT strand a lock. A long-lived adapter MUST close its outstanding connections during shutdown, because a held stream that keeps the event loop alive turns an ordinary exit into a hard kill and strands the lock.

Startup MUST tolerate the absence of optional artifacts and supported older fields. It MUST distinguish recoverable legacy shape from malformed state rather than silently guessing. A field introduced after a projection was written loads with its documented default — a projection predating skill support loads with no skills selected — while a field present in an unsupported shape remains malformed. A projection predating open turns loads its single recorded request as one open turn, or as none when it recorded no request; an absent ask ledger and absent compaction list load empty; an absent chat epoch loads as the first epoch starting at turn `0001`. Session listing SHOULD use lightweight summaries and sort by most recent activity. A session directory that fails to load MUST be listed with its diagnostic rather than omitted, and a listing produced without chain verification MUST say so.

Session resolution accepts exact name, exact full ID, or unique ID prefix. Ambiguous names or prefixes MUST fail without switching. The current session in a list is marked for the operator.

## 15. Git Adapter

The Git adapter inspects repository root, branch, and dirty status and runs check/application processes without shell interpolation. Arguments MUST be passed as an argument vector. Diagnostics MUST capture exit code, stdout, and stderr.

Check and application use the same combined patch bytes. The adapter MUST record a fingerprint for every affected old and new path — covering path existence, entry kind, symlink target where applicable, and SHA-256 of regular-file bytes — before running the acceptance-time Git check, so the recorded evidence cannot describe a state the check never observed. Immediately before application it MUST recompute and compare that fingerprint. Any difference MUST reject application and require a fresh `/check`; Git application MUST NOT run. The check MUST occur before response activation. Application MAY still fail after a matching fingerprint; that failure MUST be reported honestly and MUST NOT trigger a fuzzy fallback.

## 16. Clipboard And Editor Adapters

Clipboard operations are explicit transport actions. Copying a request and importing a response MUST not be conflated with building a request or accepting a response. Adapter errors are operator-visible and recorded where appropriate.

The clipboard is a shared, unauthenticated local channel: other software may read or replace its contents. Source context copied outbound is also disclosed to the web-chat provider and may be retained in chat history. Before copying, the UI MUST display the destination trust warning, request size, included paths, and secret-scan warnings for common credential patterns; a warning MUST require explicit confirmation but MUST NOT claim exhaustive secret detection. The gate MUST be derived from the exact bytes that will leave the machine rather than from a caller's summary of them, and every adapter MUST use the same derivation. The harness cannot prove that the persisted request is what an operator pasted, so identity binding MUST NOT be described as outbound integrity protection.

The external editor receives a temporary task file and waits for the configured program. `$VISUAL` takes precedence over `$EDITOR`. Empty or unchanged results SHOULD have deterministic behavior. Temporary files SHOULD be cleaned up without risking the previous durable task.

## 17. Application Engine

The engine is the sole coordinator of state transitions. UI code MUST NOT directly apply patches, mutate durable session files, or bypass protocol validation.

Engine operations SHOULD return structured results suitable for both terminal rendering and tests. A transition that involves artifacts, events, and projection updates MUST order them so a crash cannot leave state claiming evidence that was never written.

A session MAY have several open turns. A rejected response consumes none of them. A newly built request adds an open turn and does not invalidate the others. Accepting a response resolves exactly one open turn and leaves the rest open.

## 18. Terminal Workflow

The UI behaves more like a persistent Git tool than a chat transcript. It renders session and task identity, selected template and context, included/omitted packing, estimated token pressure, the open turns and which of them a build or copy defaults to, response status, actions, and diagnostics. A command prompt remains available at the bottom.

Recoverable commands include session listing, naming, creation, copying and resume; task, criteria, system-prompt, and template editing; adding/removing source context and skills; request building/copying; open-turn listing, labelling and discard; request re-copy; continuation clearing; handoff arming and preview; compaction; ask grant — singly, narrowed, or every pending file ask at once — local search-ask execution, and denial; command-output attachment; response import; patch checking; and explicit patch application.

Other adapters MAY present these operations differently, but each MUST expose the same disclosure gate before any outbound copy, the same distinction between locally derived facts and model prose, and the same requirement of an explicit action before a patch is applied.

### 18.1 Task And Template

Plain text MAY set a short task. Commands MUST parse deterministically and show useful usage errors without mutating state. Template IDs MUST be validated against the known set.

### 18.2 Import Response

`/receive` reads the clipboard candidate, invokes the complete engine pipeline, and renders acceptance or a precise rejection. It MUST NOT claim success merely because JSON parsed. It MUST report which turn bound and whether that resolution was stale. Every open turn remains available after rejection. A refusal MUST be rendered with its stage, its codes, and any suggestions it carries, and the notice of §6.7 for the still-open turn MUST be offered without a second command rather than leaving the operator to describe the failure themselves. `/send` builds and copies the next bound request; re-copying an open turn's persisted request MUST be a separate command that allocates nothing.

### 18.3 Check And Apply

`/check` reruns validation for an accepted active patch, refreshes its affected-path fingerprint, and reports diagnostics; initial validation already happened during import. `/apply` requires an accepted active patch, an unchanged fingerprint, presentation of the complete diff review, and explicit current operator intent. Neither command executes `suggest_command` actions.

## 19. Error Handling And Diagnostics

Errors MUST identify the failed trust-boundary stage without dumping unnecessary sensitive content. Stages include frame, repair, JSON parse, schema, identity binding, status/action consistency, patch parse, path policy, file count, Git check, ask resolution, command policy, compaction coverage, persistence, clipboard, and editor failures.

A refusal on the receive path MUST be raised at the boundary that refused it, carrying its stage, an enumerated code, the locally derived facts behind it, and any suggestion the harness can derive with confidence. The operator-visible sentence, the machine-readable code, and the suggested correction are one value; an implementation MUST NOT reconstruct any of them later by matching prose, and an adapter MUST NOT re-derive a stage a client could have been told. Where an adapter reports a refusal across a boundary, it MUST carry the structured diagnostic alongside the sentence.

A suggestion is bounded by §6.7: derived from what the harness holds, absent when nothing can be derived, and never authority.

Diagnostics MUST distinguish raw and repaired candidates. They MUST NOT describe a rejected response as active, an unexecuted suggested command as completed, or an offered command ask as run. Process failures SHOULD include sanitized stdout/stderr and exit status.

## 20. Compatibility And Recovery

Raw JSON and exact fenced JSON responses are accepted. The POC carries no compatibility layer for superseded session projections beyond documented safe defaults for newly introduced fields.

On startup after interruption, the state projection is the fast-loading index only after its event hash and the event chain have been verified. Events and artifacts remain the evidence authority. Recovery tooling MAY reconstruct a projection from verified events and artifacts only through an explicit operator action, and MUST NOT silently promote an unaccepted raw candidate to active response state.

## 21. Verification Requirements

Focused behavioral tests SHOULD cover at least:

- strict request/response schemas and unknown-field rejection;
- RFC 8785 canonicalization fixtures, sequential turn overflow, deterministic digest calculation, and identity mismatch rejection;
- exact raw and code-block framing, including rejection of surrounding prose;
- every allowed repair and nearby cases that must not be repaired;
- raw-before-parse persistence and retry behavior;
- whole-item budgeting and omitted-item reporting;
- path normalization, traversal, symlink boundaries, line ranges, and final-newline metadata;
- multiple durable regions for one file with one deduplicated authorized path;
- nested Git ignores, tracked ignored files, and mandatory generated-directory exclusions;
- skill discovery, case handling, reload, budgeting, copying, and non-authorization;
- combined change actions, file counting, and Git check/application behavior;
- every edit match tier, ambiguity and not-found refusals, CRLF and final-newline preservation, and relocation of a model diff whose header counts and offsets are wrong;
- rendered diffs that round-trip through `git apply`, and refusal of Git-metadata, ignored, generated, symlinked, and out-of-root paths;
- binding by turn ID alone, abbreviated digests, a disagreeing digest refused, and inference only with exactly one open turn;
- response-token and patch-byte ceilings, complete diff review, and apply-time fingerprint mismatch;
- atomic activation and state replacement;
- event hash-chain verification, projection mismatch recovery, and single-writer locking;
- session name/ID/prefix resolution and legacy projection loading;
- command parsing and inert suggested commands;
- re-copy allocating no turn, and a stale open turn resolving against its own `allowedPaths`;
- an unbound candidate still leaving an inbox artifact and a receipt event;
- a coded diagnostic for each refusing stage, with the facts it claims and a suggestion only where one is derivable;
- a refusal carried once into the next request as non-authorizing evidence that names the turn being built, and cleared when any reply is accepted;
- a byte-identical re-paste of an accepted reply recorded as a duplicate, not a rejection;
- `edit.not_found` advice that points at the turn's own source item rather than at an ask;
- an operator-facing `message` on a response, and a note carrying exactly one of its two spellings;
- rejection of a discarded turn's reply, and `turn_expired` at the open-turn cap;
- legacy untyped ask normalization, once-only reporting of refused and lapsed asks, and rejection of a glob as a `file` ask path;
- asks lapsing when a request is built and superseded by a later turn's reply, so grant-all acts only on what is shown;
- earlier chat paths staying in `allowedPaths` without resent content, and a handoff clearing them;
- an operator message packed beside an unchanged task, and the session orientation reporting task change and patch application;
- a cancelled send changing nothing, and a confirmed send or apply refusing when what it showed has changed;
- `coveredTurns` rejection naming an unsupplied turn;
- build failure when a required handoff does not fit, and a handoff authorizing no path;
- command policy rejection of shell metacharacters, absolute and relative program paths, and non-allowlisted programs;
- that an approval is never persisted and that execution invalidates the patch review.

The standard development checks are:

```sh
npm run typecheck
npm test
npm run build
```

## 22. Source Inventory And Traceability

The recovered specification referenced the following implementation responsibilities. Exact paths may vary in a reimplementation:

| Module | Responsibility |
| --- | --- |
| `packages/domain` | Strict protocol schemas and session types. |
| `packages/core` | Pure rules, ports, protocol, policy, and application orchestration. |
| `packages/infra` | Filesystem context/skills, durable sessions, Git, and editor adapters. |
| `packages/app` | One chat per repository: engine and lock ownership, serialized commands, the client view model, and the client contract. |
| `packages/host` | The one loopback HTTP process serving every repository's chat: request guarding, event streams, and discovery. |
| `packages/ui` | The one chat UI for the browser and the VS Code webview; no protocol, budget, or patch logic. |
| `packages/cli` | Starting the host and console, programmatic arguments, and composition. |

Behavioral tests beside these modules are executable elaborations of this specification. Protocol, transport, patch-policy, session-shape, or operator-workflow changes require matching documentation and focused-test updates.

## 23. Deliberate Non-Goals In Version 1

Webilot version 1 does not specify:

- browser DOM automation;
- automatic login or credential handling;
- direct model APIs;
- automatic execution of validation commands;
- fuzzy patch application;
- autonomous repository exploration;
- concurrent writers in one session;
- event-log replay as the primary state loader;
- semantic interpretation of continuation text beyond carrying it verbatim into the next request;
- remote session synchronization;
- process sandboxing or network isolation for an approved command;
- persisted command approvals;
- model-chosen program paths;
- regular-expression repository search;
- more than one durable session digest carried at a time.

Future specifications should treat transport adapters, model capabilities, and UI presentation as replaceable. They should retain local authority over identity, evidence, context disclosure, action policy, and side effects unless a new protocol version explicitly redesigns those boundaries.
