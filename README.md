# Webilot

Webilot is a local-first engineering harness for people whose AI is available only through a constrained web chat. It provides a persistent terminal session, repository context, token budgets, strict JSON transport, durable turn artifacts, and guarded Git patch application.

The web chat is treated as an unreliable inference transport. Webilot remains the source of truth.

## Why Strict JSON

Markdown can be damaged invisibly by a web harness. Webilot sends one versioned JSON request and accepts either one raw JSON response object or one response inside an exact `json` code block. The fenced form prevents unified-diff content from being rendered as Markdown; raw JSON avoids fence collisions when the response itself contains Markdown. Each response repeats the session ID, turn ID, and request digest.

Truncated JSON, stale responses, unknown fields, unauthorized paths, and malformed patches are rejected before Git sees them. Before strict validation, Webilot may repair a small allowlist of observed transport corruption, such as a backslash inserted before a JSON array bracket or before a backtick inside a JSON string. Repairs are lexical only: Webilot never adds missing fields, closes truncated structures, changes values, or guesses model intent. A repaired payload must still pass every protocol and turn-binding check.

The expected interaction is:

1. Build a task, skill set, and context basket locally.
2. Build and copy the generated JSON request with `/send`. This allocates a turn.
3. Paste it into Web Copilot.
4. Copy the model's complete raw JSON or fenced `json` response.
5. Import it with `/receive`.
6. Review the accepted actions locally; rerun `/check` for an explicit diagnostic if desired.
7. Apply a valid patch explicitly with `/apply`.

A session may have several turns open at once, because one task is routinely spread across more than one chat window and a chat may answer long after it was fed. Building adds an open turn; nothing else advances the turn counter. Re-copying an open request with `/copy-request` allocates nothing, and editing the task or the context basket leaves every open turn answerable. A reply is bound to the turn it names and is judged against that turn's own allowed paths and ceilings, so answering an older chat is accepted and reported as a stale resolution rather than quietly re-scoped.

No browser automation is required. A future browser adapter can implement the same transport boundary without changing sessions, protocol, policy, or Git behavior.

## Install And Run

Webilot supports Linux, macOS, and Windows and requires Node.js 22 or newer and Git. The terminal UI needs a working system clipboard; the web console does not, because the browser owns the clipboard there. Git is invoked without a shell.

### Linux (recommended setup)

Install Node.js 22+ with your distribution package manager or a version manager, and ensure Git plus a desktop clipboard provider are available. On headless Linux, clipboard exchange requires an active X11 or Wayland session (for example, `xsel` on X11).

```sh
git clone https://github.com/theokyr/webilot.git
cd webilot
npm install
npm run build
npm link
webilot /path/to/repository
```

For development:

```sh
npm run dev -- /path/to/repository
```

### macOS

Install Node.js 22+ and Git (the Xcode Command Line Tools provide Git). macOS's native clipboard is used automatically.

```sh
git clone https://github.com/theokyr/webilot.git
cd webilot
npm install
npm run build
npm link
webilot /path/to/repository
```

### Windows

Install Node.js 22+ and Git for Windows, then run from PowerShell, Windows Terminal, or Command Prompt. Native Windows clipboard support is automatic. Both drive-letter and slash-style repository paths are accepted by the CLI; protocol paths always remain safe repository-relative paths.

```powershell
git clone https://github.com/theokyr/webilot.git
cd webilot
npm install
npm run build
npm link
webilot C:\path\to\repository
```

The repository argument is optional: with none, both `webilot` and `webilot-web` operate on the current working directory, so running `webilot` from inside a checkout is the same as naming it.

A terminal or programmatic invocation starts a fresh session unless `--resume` names an existing one. Give a new session a local name with:

```sh
webilot /path/to/repository --session "parser cleanup"
webilot /path/to/repository --resume "parser cleanup"
```

Build a complete request non-interactively with:

```sh
webilot /path/to/repository \
  --session "session 1" \
  --task "Fix this issue in this file" \
  --template implementer \
  --context "README.md:25-27,src/file.ts" \
  --skill-files "/path/to/skills" \
  --skills "skill1,skill2"
```

Request JSON is written to stdout. `--response response.txt` validates a saved candidate; `--response -` keeps the process open and reads the candidate from stdin. Accepted response metadata and any context-omission warnings go to stderr so stdout remains the request transport. Patches remain inert and require an explicit application-service `apply()` call after review.

`--allow-commands` offers the user-configured allowlist and nothing else; every invocation still needs its own approval.

`--max-output-tokens <n>` sets the response budget the request states, and defaults to 16000. It is the size the model is asked to aim for, not a gate the reply has to pass: a longer answer is accepted in full and the overrun is reported on stderr and recorded in the evidence log. The inference tokens were spent before the candidate reached your machine, so a complete and otherwise valid response is never thrown away to demand a shorter rewrite.

Library consumers can import `createWebilot` from `@webilot/infra`. It creates a fresh durable session and returns the UI-independent core engine. `@webilot/domain` and `@webilot/core` expose schemas, state types, ports, request/response orchestration, patch checking, and explicit application without CLI or TUI dependencies.

### Visual Studio proof of concept

A Windows Visual Studio 2022 integration is designed but not yet implemented. The corpus review, the decision to launch the existing terminal harness at the active project's Git root rather than reimplement protocol or patch policy in C#, and the rejected alternatives are recorded in [`docs/research/visual-studio-extension-poc.md`](docs/research/visual-studio-extension-poc.md).

### Visual Studio Code / VSCodium extension

A cross-platform extension is available in [`extensions/visual-studio-code`](extensions/visual-studio-code). It provides an agent sidebar for composing tasks and operating the harness, plus **Webilot: Add Lines to Context** in the editor context menu. It embeds the UI-independent Webilot application service, so protocol validation, durable evidence, and guarded patch application do not depend on terminal command injection or a globally installed CLI. See the extension README for build, package, and local VSCodium installation commands.

## Web Console

The web console is a first-class way to run Webilot, not a demo. It serves the same engine the terminal uses, so sessions, protocol validation, evidence, and patch policy are identical.

```sh
npm install
npm run web -- .
```

That builds every workspace and starts the server, which prints one line, such as:

```text
webilot-web http://127.0.0.1:4319/#t=Nn0lVYQ4...
```

Open that exact URL. The `#t=` fragment is the console's bearer token: 32 random bytes generated for this process alone. A fragment is never sent to the server, so the token stays out of request logs, the `Referer` header, and any proxy in between; the page reads it once, keeps it in memory, and clears it from the address bar. Treat the whole URL as a credential — anyone who has it can drive the harness, including applying patches to the worktree. A new token is minted on every start, so an old link stops working.

The server binds `127.0.0.1` explicitly. It is not reachable from the LAN, it rejects any request whose `Host` header is not the loopback address it is serving, it uses no cookies, and the page it serves runs under a content-security policy that permits no inline script. Starting the server creates no session: one server process serves one repository and holds at most one locked session, and that session is created or resumed only when you ask for it.

Useful flags: `--port <n>` (`--port 0` chooses a free port and prints it), `--open` to launch the browser, `--allow-commands` to enable local command execution, which is off by default, and `--max-output-tokens <n>` to move the stated response budget from its 16000 default. Use `npm run web:dev -- .` to rebuild and restart on change.

The console reads as a chat. A list of chats on the left switches sessions in one click; a transcript in the middle shows what you sent and what came back, with every action rendered separately; and a composer at the bottom is where you type. The ＋ button beside the box attaches everything a message can carry — files and line ranges, skills, acceptance criteria, the system prompt, the answer style — and a size estimate sits above the box so you can see what the next message costs before you send it. Sending copies the request to your clipboard; the box then turns into somewhere to paste the reply, and accepting it validates the reply against the message it answers. Nothing is transmitted from the console: the browser owns the clipboard, and the server never reads or writes it.

Everything the harness knows lives behind the **Details** drawer — setup, the patch review, the ask ledger, open messages, the verified event log, and the handoff preview — and the topbar surfaces a button only when there is something waiting there, such as a patch to review or an ask to answer. The setup panel holds the editable, optional thin system prompt plus a hierarchical repository browser and a numbered source viewer: click a line, Shift-click another, save a closed or open-ended region, and keep the file open to add more regions. The default prompt reminds the model that numbered source prefixes are annotations rather than file or diff content; clearing it disables it. It is request-level instruction text, not provider-granted system-role authority. Saved regions are independently removable and are consumed by the send that packs them — the message carries the bytes, so the staging area starts empty for the next turn while skills and the system prompt stay. Interactive previews are capped at 1 MiB and 2,000 rendered lines so an unusually large source file cannot freeze the browser. The panel previews the exact packed context, token pressure, and derived allowed paths without allocating a turn.

A chat another Webilot process has open is shown with its owner and an **Unlock…** action. The dialog states the recorded process, the host, and — when the lock names this machine — whether a process with that identifier is still running; when it names another machine it says plainly that nothing here can tell. Unlocking removes the lock and nothing else: the session, its event log, and its turns are untouched, and it is not opened as a side effect.

## Continuing In A New Web Chat

A web chat eventually fills up, degrades, or has to be abandoned. Continuing in a new one does not mean starting a new Webilot session — the session, its turn numbering, and its evidence stay exactly as they are. What changes is that the next request carries a handoff.

1. `/compact` builds a turn from the `compact` template. It packs the session's turn history instead of source context, authorizes nothing, and asks the current chat for one durable digest of the goal, the decisions taken, what was tried, and what remains. Paste it, `/receive` the reply, and the digest is stored quoted and attributed to the turn that produced it. This step is optional; skip it when the chat is already unusable.
2. `/handoff arm` arms the handoff and starts a new chat epoch. `/handoff show` prints the exact Markdown that would be sent.
3. `/send` builds the next request with the handoff included as one evidence item, derived from the event log and the turn artifacts — prior turns, applied paths, current selections and skills, and the most recent compaction quoted with its source turn and digest. It contains no diff text and authorizes no path. If it does not fit the budget the generator emits a coarser but complete version rather than a cut one, and if even that cannot be packed the build fails loudly instead of shipping a request with no memory.
4. Paste it as the first message of the new chat, and carry on.

The disclosure gate says plainly that this is a re-disclosure: prior task text, notes, and paths are going to a conversation that has not seen them. The console offers the same four steps on its handoff panel.

Copying a session with `/copy` is a different thing and is not this: it forks task, acceptance criteria, system prompt, template, context, and skills into a new session ID with no history. Use it to branch work, not to continue it.

## Terminal Workflow

The screen is deliberately closer to a Git tool than a chat transcript. It shows the active task, template, selected and omitted context, estimated token pressure, the open turns, response status, and proposed actions. The command line stays at the bottom.

```text
/name <name>                 name the current session
/sessions                    list sessions; * marks the current session
/resume <name-or-id>         switch to a saved session
/new [name]                  start a new session
/copy [name]                 copy task, criteria, system prompt, template, context, and skills
/task <text>                 set a short task; plain text does the same
/criteria <a | b>            set acceptance criteria
/system [text|off|reset]     show, edit, disable, or reset the thin system prompt
/edit                        edit a long task in $VISUAL or $EDITOR
/template <id>               implement | investigate | repair-patch | review | compact
/add <path>[:start-end]      add repository context
/remove <index-or-path>      remove selected context
/clear                       remove all selected context
/context                     show selected context
/skills                      list available and selected skills
/skill add <name>            select a repository-local skill
/skill remove <name>         remove a selected skill
/send                        build, review disclosure, and copy the request
/copy-request [turn]         re-copy a built request; allocates no turn
/turns                       list open turns with age, destination, attempts
/label <turn> <text>         name a turn's destination chat
/discard <turn> [reason]     drop an open turn
/receive                     import a response from the clipboard
/asks                        list the ask ledger grouped by status
/grant <id> [path[:range]]   grant a context ask, optionally narrowed
/grant all                   grant every pending file ask in one gesture
/search <askId>              run a search ask locally and list its coordinates
/deny <id> <refusal>         refuse an ask with a typed refusal code
/run <askId>                 run an approved command ask (--allow-commands only)
/output <askId>              attach the clipboard as that ask's command output
/continuation clear          drop a carried continuation
/handoff arm|off|show        arm, disarm, or preview the handoff Markdown
/compact                     build a compaction turn
/check                       validate the active patch again
/apply                       explicitly apply the active patch
/help                        show command help
/exit                        leave Webilot; /quit is equivalent
```

Context ranges may be a single line, a closed range, or an open-ended range through the current end of file. Selections are staged for the next message and consumed when it is built; re-copying an open turn re-uses its persisted bytes and needs nothing re-staged. Several regions may select the same file; each is packed whole, while the path appears only once in the patch allowlist. The repository browser and fixed search honor standard Git ignores and always omit directories named `node_modules`, `bin`, or `obj`. This filtering controls discovery only: an exact safe ignored path may still be selected deliberately. Repository-local skills are discovered at `.github/skills/<name>/SKILL.md`. Skills are included as instructions but do not authorize patches to their own paths; only selected source context contributes to the patch allowlist.

A model may ask for context or for a command. Asks are resolved locally before you see them: Webilot derives its own display string, computes its own token estimate, and refuses with a typed reason anything it cannot resolve — a glob is not a file, and asking again for something already staged or already carried by that very message is a duplicate. Granting a file ask adds an ordinary source selection, which is what authorizes the path on the next turn, and `/grant all` handles the common several-files case in one gesture. A search ask runs locally with `/search` — fixed-string, coordinates only — and each hit can be granted as an exact `path:line` with `/grant <id> <path:line>`. Refusals are carried back to the model so it stops asking; grants are not carried past the turn that supplied them. A command ask is rendered as an argument vector, never re-joined into a shell string, and by default you either copy it and run it yourself or paste its output back as evidence.

## Durable State

Sessions live under your home directory, never in the repository. Each repository gets a project directory at `${WEBILOT_HOME:-~/.webilot}/projects/<slug>/`, where the slug is the repository's absolute path with every run of non-alphanumerics folded to a dash — the shape Claude Code and Codex use — and a `project.json` beside it records which repository that is. A session is listed for a repository only when the session's own recorded root matches, so a slug collision cannot leak another repository's chats into this one. Sessions an older Webilot wrote into `<repo>/.webilot/sessions` are moved into place on the next start, and the empty directories they leave are removed.

Each session directory contains an atomic `state.json` projection, an append-only `events.jsonl`, an `inbox/` of raw candidates, and per-turn request, raw response, repaired response, parsed response, patch, compaction, and command-output artifacts.

Every pasted candidate is written to `inbox/` under a name derived from its own bytes and the clock, and a receipt event is appended, before anything is decoded or bound. A candidate that answers no open turn therefore still leaves evidence, and a retry never overwrites an earlier attempt. If transport repair changes a candidate, the repaired text is saved separately and the event records each repair code and count. A rejection remains in the append-only event log and does not become the active response; every open turn stays retryable with its own identity.

Session names are local metadata and do not change the protocol session ID. Skill-selection and system-prompt changes are recorded as events. Sessions created before skill support load with no skills selected; sessions created before system-prompt support load with the documented thin default.

## Safety Model

- A model response cannot execute commands.
- Transport repair uses a narrow allowlist and cannot repair semantic omissions.
- Suggested commands are displayed as inert actions.
- Patches must stay within paths exposed in the request.
- File-count policy is enforced independently of the model.
- Unsafe and out-of-repository paths are rejected.
- `git apply --check --whitespace=error-all` must pass before application.
- Applying uses Git, not fuzzy generated replacement scripts.
- Existing dirty changes are never restored or stashed.
- Instruction, handoff, and evidence context authorizes no path; only selected source does.
- Repository search is fixed-string, never a model-supplied regular expression.
- Repository inventory and search honor Git ignores and never index `node_modules`, `bin`, or `obj` directories.
- The web console binds loopback only, requires a per-process token, and uses no cookies.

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
