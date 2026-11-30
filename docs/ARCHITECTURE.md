# Architecture

Webilot is an operator harness for AI products that expose unreliable, manually bridged inference transport: a chat box, but no dependable agent API. It keeps engineering state locally and treats the web chat as an untrusted external service.

## Product Boundary

The harness owns:

- repository context selection;
- prompt templates and token budgeting;
- versioned request and response envelopes;
- clipboard transport;
- session history, open turns, and recovery;
- response framing, repair, validation, and turn binding;
- patch validation, review, and application;
- resolution of model-initiated context and command asks;
- session compaction and handoff into a new chat;
- suggested validation commands and captured results.

The web model owns reasoning and proposing actions. It never directly owns files, Git, commands, or durable session state.

Browser automation is deliberately outside the core. It may become a transport adapter, but clipboard exchange remains the stable baseline when authentication, DOM structure, and response retention are outside Webilot's control.

## Data Flow

```mermaid
flowchart LR
    Operator --> Adapter[TUI, CLI, desktop, or web adapter]
    Adapter --> Engine
    Engine --> Budgeter
    Engine --> SessionStore
    Engine --> Clipboard
    Clipboard --> WebChat[Web Copilot]
    WebChat --> Clipboard
    Clipboard --> Parser
    Parser --> Policy[Action policy]
    Policy --> Git
    Git --> SessionStore
```

## Ports And Adapters

- `packages/domain`: strict Zod schemas and state types. No I/O.
- `packages/core`: deterministic context rules, budgets, protocol and patch policy, plus the UI-independent application engine expressed through ports. Chat migration lives here as the harness-neutral half: a `ChatMigrationSource` port, conversion of a neutral foreign-conversation model into digest-valid turn artifacts, and idempotent-by-provenance persistence through the session-store port.
- `packages/infra`: filesystem context and skills, durable sessions, Git, process, and editor adapters, plus harness-specific chat-migration sources (currently GitHub Copilot Chat's VS Code storage). The Git adapter owns repository inventory and fixed-search filtering: it applies standard Git ignores and the mandatory `node_modules`/`bin`/`obj` directory exclusions before an adapter can render results. `createWebilot()` inspects the repository and, unless told not to, opens a session; a long-lived adapter passes `open: false` so that starting a process does not litter sessions.
- `packages/app`: the client-facing application layer. `ChatService` owns one repository's engine — and therefore its session lock — runs commands one at a time, and projects the engine into one `ChatState` view model (transcript, action cards, pending asks, the harness-rendered diff). `Workspace` maps any path to its canonical repository and that repository's chat. `contract.ts` is the one client contract, types only: the `ChatState` clients render, the `ClientCommand`s they send, and read-only `ClientQuery`s such as ranked file search. Gestures that disclose bytes or touch the worktree answer with a `confirm` first and act only when resent confirmed. Work a command starts but need not wait for — the local searches a newly accepted reply asked for — runs afterwards as its own queued steps, republishing the state as each lands and reporting through `onNotice`, which the host relays on the same event stream.
- `packages/host`: the one loopback HTTP process per user that serves every repository's chat to every client — guarding, routing, a server-sent event stream per repository, and `host.json` discovery. Clients never lock a session; two windows on one repository share one chat.
- `packages/ui`: the one chat UI, a dependency-free bundle that imports only the app contract's types and renders every model-authored string as text. A `Platform` underneath is HTTP and SSE in the browser, or postMessage through the VS Code extension host.
- `extensions/visual-studio-code`: a thin client of the host. It holds no engine, no session, and no lock — only what needs VS Code itself: native pickers, read-only diff editors, the clipboard, context-menu gestures, and which repository the window follows.
- `packages/cli`: starts or attaches the host and opens the console, or, with `--task`, builds a request programmatically against the engine.

Each is a TypeScript workspace package with an explicit public entry point. Dependencies point inward; core never imports infra, app, host, or a client.

## Session Storage

Sessions live under the operator's home directory, never in the repository. Each repository is a project directory named after its absolute path with every run of non-alphanumerics folded to a dash, in the shape Claude Code and Codex use:

```text
${WEBILOT_HOME:-~/.webilot}/projects/-home-you-src-example/
  project.json
  sessions/<session-id>/
```

`project.json` records the repository root the directory belongs to, so an otherwise opaque slug stays legible. The slug is a name, not an identity: two paths could in principle fold to the same one, so a session is listed for a repository only when its own persisted `repositoryRoot` matches. Sessions written by an older Webilot into `<repo>/.webilot/sessions` are moved into the project directory at startup, and the empty scaffolding they leave behind is removed; a session identifier that already exists at the destination is left in place and reported rather than merged.

Each `sessions/<session-id>/` directory holds:

```text
state.json
events.jsonl
inbox/2026-07-28T101112.345Z_9f3a1c02.raw.txt
turns/0001_request.json
turns/0001_response.raw.txt
turns/0001_response.repaired.txt
turns/0001_response.json
turns/0001_patch.diff
turns/0001_compaction.json
turns/0001_command_0.json
turns/0001_command_0.stdout.txt
turns/0001_command_0.stderr.txt
```

`events.jsonl` is append-only. `state.json` is a disposable projection used for fast startup and is replaced atomically. Every inbound candidate is written to `inbox/` under a name derived from its own bytes and the clock, and a receipt event is appended, before anything is decoded or bound — so a candidate that answers no open turn still leaves evidence, and a retry never overwrites an earlier attempt. Once a candidate binds and is accepted, its bytes are also recorded under the resolved turn's artifact name.

An interactive or programmatic invocation creates a session with a new immutable protocol ID. `--session` names that new session; `--resume` explicitly names an existing one. The web adapter creates nothing until the operator asks for it. Interactive `/resume` remains an explicit in-process operator action, and a resume acquires the target lock before releasing the current one so a failed switch cannot leave the process writing to an unlocked session.

Copying creates a new session ID and records the source session in a typed event. It copies task, acceptance criteria, system prompt, template, source selections, and skill selections, but not active envelopes, packed-context projections, open turns, the ask ledger, compactions, responses, or turn artifacts. The copied session rebuilds context and starts at turn `0001`; the two sessions then evolve independently. Copying is therefore a fork, not the way to continue work in a new web chat — that is what a handoff is for.

Context selections are durable state. The UI renders repository-relative filenames and numbered line ranges, including several separately removable regions from one file and open-ended ranges through EOF. Every region remains its own whole context item, while authorization deduplicates the underlying path. Open-ended selections remain open in state so later request builds include the current end of the file. Context reaching EOF carries explicit final-newline metadata because unified-diff matching distinguishes a terminated final line from an unterminated one. Selection changes invalidate the previous packing projection. Building a request spends the staged selections — their bytes now live in the chat — but not their authority: every path a chat has been sent stays in `allowedPaths` for the rest of that chat, so a model asking for a second file never loses the first. A handoff starts a chat that holds none of them.

The filtered inventory is an affordance rather than an authorization boundary. Exact ignored or generated paths may still be selected deliberately; the filesystem context adapter independently normalizes the path, resolves its canonical target inside the repository, and reads a regular UTF-8 file.

Skills are discovered from `.github/skills/<name>/SKILL.md` and optional explicit roots with the same `<name>/SKILL.md` shape. Names resolve case-insensitively across all roots; duplicates are rejected. The engine reloads each selected file when it builds a request, then packs the complete Markdown as priority-100 context labeled `skill:<name>`. Skills are whole-item context and never enter the request's patch allowlist unless separately selected as source.

## Protocol Boundary

Requests and responses are JSON objects, not conversational prose. Responses are carried either as one raw JSON object or in one exact Markdown `json` code block; prose and loosely framed content are rejected. Each response repeats `sessionId`, `turnId`, and `requestDigest`. Actions are discriminated unions and unknown fields are rejected.

Inbound text first passes through deterministic frame decoding, then a conservative lexical repairer for measured transport mutations. The original text is always retained. A repaired candidate receives no special trust: it must parse as JSON, match one open turn's identity and digest, satisfy the strict schema, pass that turn's request policy, and pass Git validation. Missing fields, truncated content, altered identifiers, and inferred patches are never repaired.

Each session also owns an editable, optional thin system prompt. When enabled it is a bounded, required priority-100 instruction context item covered by the request digest; it is neither patch-authorizing context nor provider-granted system-role authority.

## Turn Model

A session may hold several open turns at once, because one task is routinely spread across more than one web chat and a chat may answer hours after it was fed. Building a request allocates a turn and adds it to the open set; nothing else ever advances the turn counter. Re-copying an already built request reads the persisted artifact, re-checks its digest, and allocates nothing. Editing the task, criteria, system prompt, template, selections, or skills invalidates the packing projection and the accepted response, but leaves every open turn answerable. The task is the standing goal: what an operator types after it is set travels as that one message's `operator:` instruction and never overwrites it, and every follow-up request carries a `session:` item telling the model which turn to answer, whether the task changed, and whether its last patch was applied. Send and apply confirmations quote a digest of what they showed, so a click never sends or applies something else. Turns may be labelled with the chat they were pasted into, discarded explicitly, or evicted with a loud `turn_expired` event when the open set exceeds its cap; a consumed identifier is never reused.

Response acceptance is atomic at one open turn's boundary. The engine persists raw input, binds the envelope to exactly one open turn, reloads that turn's own persisted request, and evaluates the output-token ceiling, allowed paths, and file count against it — never against the newest request. Answering an older turn is accepted and reported as a stale resolution rather than silently normalized. Only after every stage succeeds does it persist the parsed response as active and resolve that one turn. Failure leaves every open turn available for another attempt with its own identity.

A model may also ask for context or for a command. Asks are resolved locally at receipt: the harness derives its own display string, refuses anything it cannot resolve with a typed refusal, and never guesses a path. Granting a file ask goes through ordinary source selection, so patch authorization still derives only from what the operator selected. An ask is pending only until the conversation moves past it: building the next request lapses it, and a reply to a later turn supersedes it, so no stale ask is ever granted beside its correction. Refusals and lapses are reported to the model once, with the reason, rather than accumulating as standing prohibitions; grants appear only as the source they attached.

Carrying a session into a fresh web chat is a handoff: one generated evidence item, derived from the event log and turn artifacts, optionally quoting the newest model-authored compaction with its source turn and content digest. It shrinks through four whole renderings rather than being cut, contains no diff text, and authorizes nothing.

## Token Policy

The configured context window is divided in this order:

1. Reserve response tokens.
2. Reserve protocol and template overhead.
3. Include the task and acceptance criteria.
4. Include selected skill instructions and explicit operator-selected context in priority order.
5. Omit whole context items that do not fit.

Webilot never cuts a skill, source excerpt, or JSON envelope to satisfy a budget. Counts are estimates and are displayed before transport.

## Safety Policy

Patch actions are inert until explicitly applied. A patch must parse, remain inside the repository, obey the request's path and file-count policy, and pass Git's check. Application uses `git apply`; there is no fuzzy search-and-replace fallback. Suggested commands are displayed and never automatically executed. Dirty worktrees are supported and are never restored or stashed. Every state transition and process result is recorded.

Local command execution is off unless the operator turns it on, and it is not sandboxed: there is no container, no seccomp profile, and no network namespace. An approved command runs with the operator's own privileges in the repository root and can read the whole repository. The controls are the floor policy — an argument vector rather than a shell string, a bare program name resolved from a constructed environment, no interpreters or network clients, only read-only `git` subcommands — an allowlist held in the user configuration directory rather than in the repository, and a fresh approval for every single invocation that is never stored. Running a command invalidates any pending patch review, because validation commands write files.

The web console is a local HTTP surface and is treated as one: it binds loopback explicitly, checks `Host` so DNS rebinding cannot reach it, requires a per-process bearer token delivered in the URL fragment so it never reaches a log, uses no cookies and implements no CORS, and serves a page under a strict content-security policy that permits no inline script. Its authority is the same `git apply` the terminal has, so none of that is decorative.
