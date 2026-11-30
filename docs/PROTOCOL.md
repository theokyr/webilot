# Webilot Protocol 1

Webilot speaks three envelopes. It generates a **request**; the model returns a **response**; and when a response is refused, Webilot may hand back a **rejection** naming exactly what failed and, where it can derive one confidently, how to fix it.

Requests use one raw JSON object, serialized without insignificant whitespace to reduce the bytes and tokens disclosed to the web chat. Responses may use one raw JSON object or one object inside an exact Markdown `json` code block. The fenced form keeps a web renderer from interpreting unified-diff content as Markdown; raw JSON avoids collisions when a response string contains a Markdown fence. No prose or additional blocks are allowed.

The action set is additive within `webilot/1`; a newer harness accepts strictly more and produces requests a prior harness still validates.

## Request

Webilot generates the request. `requestDigest` is SHA-256 over the request fields before the digest is attached. `sessionId` is the durable machine identity; an optional human-readable session name is local metadata and is never sent in a `webilot/1` envelope.

Context labels contain a repository-relative filename and, for excerpts, the selected line range. An open-ended label such as `README.md:121-` means line 121 through the current EOF. Context reaching EOF ends with `[[webilot:eof final-newline-present]]` or `[[webilot:eof final-newline-absent]]`; this metadata describes the source and is not file content.

Context items carry one of three kinds. `source` items are the operator's selected repository excerpts and are the only items that contribute to `constraints.allowedPaths`. `instruction` items carry behavior. `evidence` items carry locally derived material about the session itself. Neither instruction nor evidence can authorize a path.

Generated items use reserved labels:

| Label | Kind | Priority | Content |
| --- | --- | --- | --- |
| `system:operator` | instruction | 100 | the optional operator-edited thin system prompt |
| `operator:<turnId>` | instruction | 100 | what the operator says with this one message; the task stays the standing goal |
| `skill:<name>` | instruction | 100 | a selected repository skill, reloaded at build time |
| `continuation:<turnId>` | instruction | 100 | the verbatim continuation of an accepted `partial` response |
| `policy:commands` | instruction | 100 | the argument-vector prefixes an operator may be offered |
| `handoff:<sessionId8>@<turnId>` | evidence | 95 | locally derived memory of this session for a new chat |
| `session:<turnId>` | evidence | 95 | where this message sits in its chat: the turn to answer, whether the task changed, what became of the last reply and its patch, and which earlier files stay editable |
| `rejection:<turnId>` | evidence | 92 | the refusal a still-open turn last received, with its codes and suggestions |
| `history:<turnId>` | evidence | 90 | one prior turn reduced to status, patched paths, and quoted summary |
| `asks:<turnId>` | evidence | 80 | asks refused or left unanswered since the last message, each reported once |
| `ask-fitted:<askId>` | evidence | 80 | a granted file ask attached as other than it named: past the end of file, or the operator's own range |
| `search:<askId>` | evidence | 80 | coordinates of a search the operator ran; no content |
| `command:<askId>` | evidence | 80 | captured output of a command the operator ran |
| `reference:<path>` | evidence | — | a read-only file from outside the repository; never editable |

Skill and handoff files are not patch-authorized unless separately selected as source context.

```json
{
  "protocol": "webilot/1",
  "kind": "request",
  "sessionId": "d1ed...",
  "turnId": "0001",
  "requestDigest": "64 lowercase hexadecimal characters",
  "template": "Implement the smallest complete behavior...",
  "task": "Make approval select and reveal the next item.",
  "acceptanceCriteria": [
    "The next unapproved item becomes active."
  ],
  "repository": {
    "rootName": "project",
    "branch": "main",
    "dirty": true
  },
  "constraints": {
    "maxFiles": 3,
    "maxOutputTokens": 2000,
    "allowedPaths": [
      "src/review.ts",
      "src/review.test.ts"
    ],
    "forbiddenActions": [
      "execute_commands",
      "emit_partial_patch"
    ]
  },
  "context": [
    {
      "id": "system-prompt-1",
      "kind": "instruction",
      "label": "system:operator",
      "content": "Return one complete webilot/1 response as raw JSON or one fenced json block...",
      "priority": 100,
      "estimatedTokens": 48
    },
    {
      "id": "skill-2",
      "kind": "instruction",
      "label": "skill:testing",
      "content": "# Testing\n\nRun the narrowest relevant test first.\n",
      "priority": 100,
      "estimatedTokens": 18
    }
  ]
}
```

`system:operator` is optional request-level instruction text, capped at 2,000 characters and covered by `requestDigest` as a complete context item. New sessions use a deliberately thin default that teaches edit actions, the turn to answer, and what the harness's own evidence items mean. The operator may edit it or disable it by saving an empty value, in which case the item is omitted. When enabled it is required to fit whole rather than being silently dropped. It carries no patch authorization and has no provider-granted system-role authority.

Skills use the existing context-item schema and do not version or extend the envelope. Skill IDs are request-local packing identifiers, token counts are approximate, and a complete item may be omitted when it does not fit. `constraints.allowedPaths` lists every repository path this chat has been sent as source: the source items of this request, and the paths earlier requests of the same chat carried, whose content is not repeated. Each entry is the harness's own normalized path rather than a value parsed back out of a display label. A new chat begun by a handoff starts with none.

`constraints.forbiddenActions` states `execute_commands` while no local execution allowlist is configured and `execute_commands_locally` once one is, because in that configuration the model still executes nothing itself but a command it asks for may be run by the operator. A field that overstates the restriction would be worse than an absent one.

## Response

The model names the turn it answers with `turnId` and includes `protocol`, `kind`, `status`, `summary`, `actions`, and `continuation`. `sessionId` and `requestDigest` are optional; when present they must agree with the turn, and a digest may be abbreviated to its first eight or more lowercase hexadecimal characters. `turnId` is a string, copied exactly (`"0004"`, not `4`). A response that names no turn binds when exactly one turn is open, and the operator is told it was inferred. The harness stores every accepted response under the bound turn's full identity. One optional field is defined: `message`, up to 4,000 characters of prose addressed to the operator — the sentence that would accompany a question, a caveat, or a hand-back. `summary` stays the one-line headline; `message` is what a chat client renders as the model speaking. It is untrusted model text, it authorizes nothing, and it is shown as chat rather than as a harness statement. Every other unknown field is invalid.

Files change through `edit`, `write`, and `delete` actions. The model says what text to change, and the harness locates it, renders the unified diff, and validates that diff with Git; a model never writes hunk headers or counts. See [Change Actions](#change-actions).

The preferred response is wrapped in a single code block whose opening line is exactly three backticks followed by `json`, and whose closing line is exactly three backticks. The same object may instead be returned as raw JSON with no fence:

````text
```json
{
  "protocol": "webilot/1",
  "kind": "response",
  "sessionId": "d1ed...",
  "turnId": "0001",
  "requestDigest": "64 lowercase hexadecimal characters copied from the request",
  "status": "complete",
  "summary": "Advance to the next unapproved item after approval.",
  "message": "I kept the reducer pure and moved the scroll into the view; say if you would rather it stayed in the handler.",
  "actions": [
    {
      "type": "edit",
      "path": "src/review.ts",
      "summary": "Select and scroll to the next pending item.",
      "edits": [{ "find": "  approve(item);\n", "replace": "  approve(item);\n  selectNext();\n" }]
    },
    {
      "type": "suggest_command",
      "command": "npm test -- review.test.ts",
      "purpose": "Validate approval navigation."
    }
  ],
  "continuation": null
}
```
````

Allowed action types are:

- `edit`: up to fifty `{find, replace}` pairs against one file;
- `write`: a file's complete new content, creating it or replacing it whole;
- `delete`: removes one file;
- `patch`: a unified diff, accepted for compatibility and relocated by its text;
- `request_context`: up to five typed asks (`file` or `search`) with reasons;
- `request_command`: an argument vector the operator may run for its output; never self-executing;
- `compaction`: a durable session digest with the turns it claims to cover;
- `suggest_command`: an inert validation suggestion;
- `note`: a concise finding or explanation, carrying exactly one of `text` or `message`. The two spellings mean the same thing; which one arrives is a transport detail, and supplying both or neither is invalid.

`needs_context` status requires a `request_context` or a `request_command` action. `partial` requires a continuation string and may contain only complete actions. Partial JSON and partial patches are invalid.

Receiving an envelope does not complete or advance a turn. A response that changes files is accepted only after every change action is applied in order to an in-memory copy and the diff the harness renders from it passes path and file-count policy plus `git apply --check`. A rejected candidate leaves every open turn unchanged, so a corrected response repeats the same identity fields. `/check` repeats validation for an already accepted active patch; it is not the first malformed-patch gate.

A response may answer any turn the harness still lists as open, not only the newest. The harness names the open turns in its rejection diagnostic when nothing matches. Answering an older turn is accepted, reported as a stale resolution, and judged against that turn's own constraints.

### Change Actions

```json
{ "type": "edit", "path": "src/review.ts", "summary": "Advance after approval.",
  "edits": [{ "find": "  approve(item);\n", "replace": "  approve(item);\n  selectNext();\n" }] }
{ "type": "write", "path": "src/next.ts", "summary": "New helper.", "content": "export const next = 1;\n" }
{ "type": "delete", "path": "src/legacy.ts", "summary": "Unused since the refactor." }
```

Each `find` is copied from the current file and must occur in it exactly once; a few distinctive lines are enough. The harness tries an exact match first, then whole lines ignoring trailing whitespace, then whole lines ignoring indentation (re-indenting the replacement to match), and finally the same after removing a `12 | ` excerpt prefix if every line carries one. The first tier that finds anything decides: one match is applied, several are refused as `edit.ambiguous` with their line numbers, none is refused as `edit.not_found` with the closest region as a pointer. Every loose match is listed on the review. Edits to one file apply in order, each to the result of the one before, and later actions see earlier ones.

A `patch` action's unified diff is read the same way: each hunk's context and `-` lines are what to find, and its context and `+` lines the replacement. Header counts are ignored and offsets are consulted only for a hunk with no old lines, so a diff with drifted counts or stale line numbers still applies when its text is right.

Paths are repository-relative. A path no source selection named may still be changed; it is flagged as unselected for the operator's review. Git metadata, ignored and generated paths, symbolic links, and non-text files are refused with `patch.path_refused`. CRLF files stay CRLF, and introduced trailing whitespace is reported rather than refused.

### Context Asks

```json
{ "type": "request_context", "requests": [
  { "ask": "file", "path": "src/review.ts", "start": 40, "end": 120, "reason": "approval handler body" },
  { "ask": "search", "query": "resolveApproval", "scope": "src/**", "reason": "locate the definition" }
]}
```

A `file` ask names one repository-relative path and an optional inclusive line range; `end` may be `null` for a range through the current end of file. A glob is not a path and is refused. A `search` ask is a fixed string, never a regular expression, with an optional conservative repository-relative scope glob using `*`, `**`, or `?`; Git pathspec magic, absolute paths, traversal, and ambiguous `**` placement are refused. Search returns path, line, and a capped excerpt rather than file content. Ask identifiers come from the position of the ask in the accepted envelope; a model-supplied identifier is ignored. Granting a `file` ask adds an ordinary source selection, which is what authorizes its path on the next turn. A range running past the end of the file is granted as the lines that exist (one starting past the end slides back to end at the last line), and the next request carries an `ask-fitted:<askId>` evidence item saying what was asked and what was attached. An ask is pending only until the conversation moves past it: building the next request lapses whatever is still pending, and an accepted reply to a later turn supersedes what an earlier turn's reply left pending. Refused and lapsed asks are reported once, in the next request's `asks:<turnId>` evidence item; a `duplicate` refusal means the bound turn's own context already held the item.

### Command Asks

```json
{ "type": "request_command", "argv": ["npm", "test", "--", "review.test.ts"],
  "purpose": "Confirm the approval navigation assertion currently fails.", "expect": "both" }
```

`argv` is an argument vector, never a shell string, and Webilot never tokenizes a string into one. The action carries no execution authority: by default the operator copies the vector, runs it themselves if they choose, and pastes the output back as a `command:<askId>` evidence item. Where local execution is enabled, the program must be a bare name resolved from a constructed environment, the vector must match an operator-configured prefix held outside the repository, and every invocation needs a fresh approval that is never stored.

### Compaction

```json
{ "type": "compaction",
  "digest": "The session is refactoring approval navigation. Decided: keep the reducer pure...",
  "coveredTurns": ["0004", "0005", "0006"] }
```

A compaction is requested by the `compact` template, whose request carries `history:<turnId>` items and an empty `allowedPaths`. `coveredTurns` is checked against the turn history actually packed; a claim naming a turn that was not supplied rejects the response. The digest is stored quoted, attributed to its source turn and content digest, and later carried inside a `handoff:` item. It authorizes nothing.

## Rejection

A refused candidate leaves every open turn unchanged, so the harness can say what was wrong and let the same turn be answered again. The operator may hand back one rejection envelope, generated by Webilot, never by the model:

```json
{
  "protocol": "webilot/1",
  "kind": "rejection",
  "sessionId": "d1ed...",
  "turnId": "0004",
  "requestDigest": "64 lowercase hexadecimal characters",
  "stage": "policy",
  "errors": [
    {
      "code": "edit.not_found",
      "message": "Find text does not occur in src/review.ts (action 0, edit 0)",
      "detail": { "path": "src/review.ts", "action": 0, "edit": 0 },
      "suggestions": [
        "src/review.ts is in turn 0004's own context as src/review.ts, and that item is its current text. Copy each find verbatim from it; it must occur exactly once. Do not ask for src/review.ts again."
      ]
    }
  ],
  "openTurns": [{ "turnId": "0004", "requestDigest": "64 lowercase hexadecimal characters" }],
  "retry": "Your previous response was not accepted because an action violated the constraints this turn was given. Turn 0004 is still open. ..."
}
```

`stage` names the boundary that refused the candidate, in the order the receive path evaluates them: `frame`, `json`, `binding`, `schema`, `policy`, `git`, and `harness`. `budget` is retired — an over-budget response is accepted with a warning — but remains in the enumeration so envelopes recorded by earlier sessions still parse. The last means the harness itself failed locally and the model is not being asked to correct anything.

`turnId` and `requestDigest` are the identity of the turn that stayed open, so a corrected response repeats them verbatim. Both are `null` when nothing bound; `openTurns` then names every turn that can still be answered, which is the same list the binding diagnostic quotes.

Each entry in `errors` carries an enumerated `code`, the harness's own sentence, optional locally derived `detail`, and `suggestions`. Codes are additive within `webilot/1`; branch on the code rather than parsing the message. Defined codes are:

| Stage | Codes |
| --- | --- |
| `frame` | `frame.not_json_object`, `frame.fence_not_exact`, `frame.truncated` |
| `json` | `json.parse_failed` |
| `binding` | `binding.identity_missing`, `binding.session_mismatch`, `binding.turn_not_open`, `binding.digest_mismatch`, `binding.no_open_turns` |
| `budget` | `budget.output_tokens_exceeded` (retired; never emitted) |
| `schema` | `schema.unknown_field`, `schema.missing_field`, `schema.invalid_value`, `schema.invalid_combination` |
| `policy` | `edit.not_found`, `edit.ambiguous`, `edit.invalid`, `patch.path_refused`, `patch.malformed_diff`, `patch.unsupported_change`, `patch.file_count_exceeded`, `patch.size_exceeded`, `patch.empty`, `compaction.turn_not_supplied`; retired and never emitted: `patch.incomplete`, `patch.hunk_counts_mismatch`, `patch.path_unauthorized` |
| `git` | `git.apply_failed` |
| `harness` | `harness.request_unreadable`, `harness.internal` |

`suggestions` are emitted only where the harness can derive the correction from what it already holds: the digest it recorded, the paths it authorized, the counts a hunk header declared, the coordinates Git reported. An empty array is the honest answer when it cannot, and is never padded with a guess. A suggestion is advice, not authority: it grants no path, opens no turn, and is judged like any other content when the corrected response arrives.

A rejection contains no repository content beyond what that turn already disclosed, and Webilot never sends one on its own. The notice is offered to the operator, who chooses whether to paste it. The refusal is also carried into the next request the session builds, once, as a `rejection:<turnId>` evidence item, so a model that never saw the notice still learns what was refused. That item names the new request's turn as the one to answer, so the model folds its correction into that answer rather than replaying the refused identity. Accepting any reply clears it.

## Transport Repair

Webilot preserves inbound text verbatim before parsing it. It accepts an exact raw JSON-object frame or removes an exact single code-block frame. This is deterministic framing, not repair: prose, another fence label, nested fences, and multiple blocks are rejected. Whitespace around either form is not content and is tolerated, so copied text may end with a newline. A raw frame may contain backticks inside JSON strings because it has no outer Markdown delimiter to collide with.

A conservative pre-parser may then remove only known transport-added escapes:

- an unescaped backslash immediately before `[` or `]` outside a JSON string;
- an unescaped backslash immediately before a backtick inside a JSON string.

A backslash that is itself escaped is left alone: `"\\` followed by a backtick is a valid string containing a backslash and a backtick, which a diff of shell or Markdown source produces routinely.

If repair occurs, Webilot saves the candidate separately and records repair codes and counts in the event log. Repair does not add fields, close JSON, rewrite escapes generally, alter identity fields, or synthesize actions. The candidate is accepted only if every normal protocol check succeeds afterward.

## Token Policy

Response capacity and protocol overhead are reserved before tasks, skills, and source context are packed. Context items are included whole in priority order or omitted whole; Webilot never truncates a skill, source excerpt, or JSON envelope to meet a budget.

`maxOutputTokens` defaults to 16,000 and is set per harness invocation with `--max-output-tokens`. It is the size the request asks the model to stay within, not a gate the answer must pass: a longer response is accepted in full, the operator is warned, and a `response_over_budget` event records the estimate alongside the stated limit.

## Safety Policy

Patch and command actions are inert. Changes must stay inside the repository on editable paths, obey the independent file-count limit, and pass Git validation of the diff the harness renders; paths outside the selection are flagged for review. Commands are suggestions only. Existing worktree changes are neither restored nor stashed.

`request_command` never executes automatically, never from a stored approval, and running one invalidates any pending patch review. Webilot does not sandbox: a command an operator approves runs with the operator's own privileges and can read the whole repository.

Model-authored strings shown to an operator as decision material are byte-capped: 280 characters for an ask `reason` and a command `purpose`, 200 for a `query`, 120 for a `scope`, and 20,000 for a compaction `digest`.

The untyped `{path, reason}` ask is deprecated. It is still accepted and is normalized on receipt so previously persisted artifacts re-parse, and no template teaches it.
