# Webilot

Webilot is a local-first engineering harness for people whose AI is available only through a constrained web chat. It keeps repository context, token budgets, strict JSON transport, durable turn artifacts, and guarded Git changes on your machine, and gives you one chat UI for them — in the browser or in VS Code — over a background host that owns every session.

The web chat is treated as an unreliable inference transport. Webilot remains the source of truth.

## How A Turn Works

1. Attach files, line ranges, and skills, and write what you want done. That first text is the task; anything you type later is a follow-up sent alongside it, and the task changes only when you edit it.
2. Send: the request is built and copied to your clipboard. Paste it into your web chat.
3. Copy the model's reply — one JSON object, raw or in a `json` code block — and paste it back.
4. Webilot checks the reply against the message it answers and shows the change it would make. If the model asks for files or searches, answer them from the ask bar; whatever you leave unanswered lapses when you send the next message.
5. Apply it explicitly, after reviewing the diff.

Models are good at saying _what_ text should change and bad at saying _where_: a hand-written unified diff with exact hunk counts and byte-exact context, escaped inside a JSON string, fails far more often than the change itself is wrong. So the model never writes a diff. It sends `edit` actions — text to find in the current file and what to put there — or `write` and `delete`. Webilot locates each edit (exactly, then tolerating trailing whitespace, indentation drift, or a copied `12 | ` excerpt prefix, and refusing anything ambiguous), renders the unified diff itself, and validates that diff with `git apply --check`. A `patch` action with a model-written diff is still accepted, and is relocated the same way by its own text, so wrong hunk counts and stale line numbers no longer refuse a correct change. See [the wire protocol](docs/PROTOCOL.md#change-actions).

A reply names the turn it answers with `turnId`; the session ID and request digest are optional and must agree when present. Several turns may be open at once — one task is routinely spread across more than one chat — and a reply is judged against its own turn's request, so answering an older chat is accepted and reported rather than quietly re-scoped. Truncated JSON, unknown fields, refused paths, and finds that do not match are rejected with a coded refusal you can paste back; the turn stays open and a corrected reply binds to it.

## Install And Run

Webilot supports Linux, macOS, and Windows and requires Node.js 22 or newer and Git. Git is invoked without a shell.

```sh
git clone https://github.com/theokyr/webilot.git
cd webilot
npm install        # one install, every workspace including the VS Code extension
npm run build
npm link
webilot /path/to/repository     # or run it inside the repository
```

`webilot` starts the background host if none is running, opens the repository's chat — resuming its latest session, or the one `--resume <name-or-id>` names — and opens the browser console. `--no-open` only prints the URL. The host serves every repository you open, keeps one chat per repository, and exits after 30 idle minutes with nothing attached. Run it in the foreground with `webilot-host` for diagnostics.

### Visual Studio Code / VSCodium

The extension in [`extensions/visual-studio-code`](extensions/visual-studio-code) renders the same chat in a sidebar and attaches to the same host — it starts one with VS Code's own runtime if needed, so no separate Node.js is required. A browser tab and any number of VS Code windows can be on the same session at once. See the extension README for build and install commands.

### Web Agents (Copilot Agent Builder)

[`copilot-agent/`](copilot-agent) holds what to give a web chat agent so it answers Webilot well: `SYSTEM.md` is a short system prompt for the agent's instructions field, and `SKILL.md` is the `webilot-usage` skill with the full response contract — edit actions, context asks, statuses, and how to handle a rejection. Upload both to the agent once; every request then needs only to be pasted.

### Programmatic Use

With `--task`, `webilot` builds one request without the console and writes it to stdout:

```sh
webilot . --task "Fix the off-by-one" --context src/a.ts:10-40 --response reply.json
```

Library consumers can import `createWebilot` from `@webilot/infra` for the engine, or `ChatService` and `Workspace` from `@webilot/app` for the client-facing layer.

## The Console

The console reads as a chat: what you sent and what came back, every action rendered separately, and a composer at the bottom. The ＋ button attaches files and line ranges, skills, acceptance criteria, the system prompt, and the answer style; a size estimate shows what the next message costs before you send it. The file picker searches the host's cached repository index with fuzzy, ranked matching and draws only the rows in view, so a repository of a hundred thousand files stays responsive; with no query it browses one folder at a time.

Everything that discloses bytes or touches the worktree asks first — sending, re-copying, discarding, applying — and nothing is transmitted from Webilot itself: you paste into the chat yourself.

The host binds `127.0.0.1` only, rejects any request whose `Host` is not that loopback authority or whose `Origin` is foreign, requires a per-process bearer token, and serves its page under a content-security policy with no inline script. The token travels in the URL fragment, never a query, and is recorded with the port in `${WEBILOT_HOME:-~/.webilot}/host.json` with owner-only permissions. Treat the console URL as a credential: anyone with it can drive the harness, including applying changes to the worktree.

## Continuing In A New Web Chat

A web chat eventually fills up or degrades. Continuing in a new one keeps the session, its turn numbering, and its evidence.

1. Optionally pick the `compact` answer style and send: the request carries the turn history instead of source and asks the current chat for one durable digest. Paste the reply; the digest is stored quoted and attributed.
2. Choose **Hand off to a new chat** from the ＋ menu. The next message carries a handoff — prior turns, applied paths, current selections, and the latest digest — derived from the event log. It contains no diff text and selects nothing.
3. Send, paste it as the first message of the new chat, and carry on.

## Durable State

Sessions live under your home directory, never in the repository. Each repository gets a project directory at `${WEBILOT_HOME:-~/.webilot}/projects/<slug>/`, where the slug is the repository's absolute path with every run of non-alphanumerics folded to a dash — the shape Claude Code and Codex use — and a `project.json` beside it records which repository that is. A session is listed for a repository only when the session's own recorded root matches, so a slug collision cannot leak another repository's chats into this one. Sessions an older Webilot wrote into `<repo>/.webilot/sessions` are moved into place on the next start, and the empty directories they leave are removed.

Each session directory contains an atomic `state.json` projection, an append-only `events.jsonl`, an `inbox/` of raw candidates, and per-turn request, raw response, repaired response, parsed response, patch, compaction, and command-output artifacts.

Every pasted candidate is written to `inbox/` under a name derived from its own bytes and the clock, and a receipt event is appended, before anything is decoded or bound. A candidate that answers no open turn therefore still leaves evidence, and a retry never overwrites an earlier attempt. If transport repair changes a candidate, the repaired text is saved separately and the event records each repair code and count. A rejection remains in the append-only event log and does not become the active response; every open turn stays retryable with its own identity.

Session names are local metadata and do not change the protocol session ID. Skill-selection and system-prompt changes are recorded as events. Sessions created before skill support load with no skills selected; sessions created before system-prompt support load with the documented thin default.

## Safety Model

- A model response cannot execute commands.
- Transport repair uses a narrow allowlist and cannot repair semantic omissions.
- Suggested commands are displayed as inert actions.
- The model never supplies coordinates: Webilot locates each edit by its text, refuses ambiguity, and renders the diff itself.
- A change to a path no selection named is allowed but flagged in review; Git metadata, ignored, generated, symlinked, and out-of-repository paths are refused.
- File-count policy is enforced independently of the model.
- `git apply --check` must pass on the rendered diff before it is offered, and applying uses Git.
- Existing dirty changes are never restored or stashed.
- Instruction, handoff, and evidence context never counts as selected source.
- Repository search is fixed-string, never a model-supplied regular expression.
- Repository inventory and search honor Git ignores and never index `node_modules`, `bin`, or `obj` directories.
- The host binds loopback only, requires a per-process token, and uses no cookies.

Local command execution is off unless you pass `--allow-commands`, and it is not sandboxed. There is no container, no seccomp profile, and no network isolation: a command you approve runs with your own privileges in the repository root and can read the entire repository. The controls are the floor policy — an argument vector rather than a shell string, a bare program name with no interpreters or network clients, and only read-only `git` subcommands — an allowlist you keep at `${XDG_CONFIG_HOME:-~/.config}/webilot/commands.json` rather than in the repository, where a cloned repository would choose it for you, and a fresh approval for every single invocation that is never stored. Running a command invalidates any pending patch review, because validation commands write files.

See [the reimplementation specification](docs/SPEC.md), [the architecture](docs/ARCHITECTURE.md), and [the wire protocol](docs/PROTOCOL.md).

## Development

```sh
npm run format:check
npm run lint
npm run typecheck
npm test
npm run build
```

Run the complete local quality gate with `npm run check`. Use `npm run format` to apply Prettier formatting.

## License

Webilot is released under the [MIT License](LICENSE).
