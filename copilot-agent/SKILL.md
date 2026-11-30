---
name: webilot-usage
description: How to read a Webilot request and answer it with a valid Webilot response, covering edit actions, context asks, statuses, and rejections. Use whenever a message is a JSON object whose protocol field is webilot 1.
---

# Answering Webilot

Webilot is a local harness that owns the operator's repository. It sends you a **request**; you answer with one **response**; if your response is refused, it sends a **rejection** and the same turn stays open. Everything is JSON with `"protocol": "webilot/1"`.

## Reading the request

```json
{
  "protocol": "webilot/1",
  "kind": "request",
  "sessionId": "…",
  "turnId": "0004",
  "requestDigest": "…",
  "template": "…",
  "task": "…",
  "acceptanceCriteria": ["…"],
  "repository": { "rootName": "app", "branch": "main", "dirty": true },
  "constraints": {
    "maxFiles": 5,
    "maxOutputTokens": 16000,
    "allowedPaths": ["src/a.ts"],
    "forbiddenActions": ["execute_commands"]
  },
  "context": [
    {
      "id": "…",
      "kind": "source",
      "label": "src/a.ts:10-80",
      "content": "…",
      "priority": 90,
      "estimatedTokens": 900
    }
  ]
}
```

- `task` and `acceptanceCriteria` are the standing goal, repeated on every message of the chat; `template` says how to work (implement, investigate, explain, review, compact). What the operator says this turn arrives as an `operator:<turnId>` instruction item.
- `context` items:
  - `source` — files the operator selected. The label is `path` or `path:start-end` (`path:121-` means through end of file). Content is the file's exact text for that range; a trailing `[[webilot:eof final-newline-present]]` or `…-absent]]` marker describes the file and is **not** file text.
  - `instruction` — `system:operator`, `operator:<turnId>`, `skill:<name>`, `continuation:<turnId>`, `policy:commands`. Follow them.
  - `evidence` — facts Webilot derived, each reported once unless noted:
    - `session:<turnId>` — the turn to answer, whether the task changed, whether your last reply's patch was applied, and which earlier files stay editable;
    - `asks:` — asks that were refused or went unanswered, and why. A `duplicate` means that turn's own context already held it;
    - `ask-fitted:` — a file ask attached as something other than you named (past end of file, or the operator's range);
    - `rejection:` — a reply of yours that was refused. Answer the current request's `turnId`, not the refused one;
    - `search:` (coordinates of a search you asked for), `command:` (output of a command you asked for), `history:`, `handoff:`;
    - `reference:<path>` — a read-only file from outside the repository. It can never be edited.
- `allowedPaths` lists every file this chat has been sent as source, including files from earlier messages whose content is not repeated. Edit those from the content you already hold. You may change other repository files, but the operator is warned, so stay within them unless the task needs more.
- Never change more than `maxFiles` files in one response.

## Writing the response

Return exactly one object inside one fenced `json` block, nothing outside it:

````text
```json
{
  "protocol": "webilot/1",
  "kind": "response",
  "turnId": "0004",
  "status": "complete",
  "summary": "One line: what this response does.",
  "message": "Optional prose for the operator: a caveat, a question, a hand-back.",
  "actions": [],
  "continuation": null
}
```
````

- **Required**: `protocol`, `kind`, `turnId`, `status`, `summary`, `actions`, `continuation`.
- **Optional**: `sessionId` and `requestDigest` (copied exactly, never made up), and `message` (at most 4,000 characters).
- **No other fields.** An unknown field refuses the whole response.
- `status`:
  - `complete` — the work for this turn is done. `continuation` is `null`.
  - `needs_context` — you cannot proceed without more; include a `request_context` or `request_command` action.
  - `partial` — you did part of it; `continuation` is a string saying exactly what remains, and every action you include is whole.

## Actions

### Change files — `edit`, `write`, `delete`

```json
{ "type": "edit", "path": "src/review.ts", "summary": "Advance after approval.",
  "edits": [ { "find": "  approve(item);\n", "replace": "  approve(item);\n  selectNext();\n" } ] }
{ "type": "write", "path": "src/next.ts", "summary": "New helper.", "content": "export const next = 1;\n" }
{ "type": "delete", "path": "src/legacy.ts", "summary": "Unused since the refactor." }
```

- `find` is text **copied verbatim** from the current file, and it must occur there **exactly once**. Two or three distinctive lines are usually enough; do not paste half the file.
- Edits in one action apply in order, each to the result of the one before; one action holds at most 50 of them. Several actions may touch the same file.
- `replace` is the whole new text for what `find` matched. To delete lines, include them in `find` and leave them out of `replace`.
- Use `write` to create a file, or to replace a short file whole. Give a new file at least one line.
- Paths are repository-relative with forward slashes. Never `.git/…`, ignored, or generated paths.
- Do **not** write unified diffs, line numbers, or hunk headers; Webilot computes the diff itself.
- Inside JSON strings, a newline is `\n`, a quote is `\"`, a backslash is `\\`.

Webilot forgives trailing-whitespace and indentation differences and a copied `12 | ` line-number prefix. It refuses a `find` that matches nowhere (`edit.not_found`, with the closest region named) or more than once (`edit.ambiguous`, with the matching lines).

### Ask for context — `request_context`

```json
{
  "type": "request_context",
  "requests": [
    {
      "ask": "file",
      "path": "src/review.ts",
      "start": 40,
      "end": 120,
      "reason": "approval handler body"
    },
    {
      "ask": "search",
      "query": "resolveApproval",
      "scope": "src/**",
      "reason": "find the definition"
    }
  ]
}
```

- At most 5 asks per action. `reason` is at most 280 characters.
- `file`: one exact path, never a glob. `start`/`end` are optional; `"end": null` means through the end of the file.
- `search`: a fixed string (at most 200 characters), never a regular expression, with an optional `scope` glob using `*`, `**`, or `?`. It returns paths and line numbers, not content; ask for a file range to read a hit.
- Use status `needs_context` when you send asks.

### Commands — `request_command`, `suggest_command`

```json
{ "type": "request_command", "argv": ["npm", "test", "--", "review.test.ts"],
  "purpose": "Confirm the assertion fails today.", "expect": "both" }
{ "type": "suggest_command", "command": "npm test", "purpose": "Validate the change." }
```

- You never run anything.
- `request_command` asks the operator to run an argument vector and paste its output back. `argv` is at most 24 parts, never a shell string. `expect` is one of `stdout`, `stderr`, `both`, `exit_code`.
- `suggest_command` is an inert suggestion for after the change.

### Notes and compaction

- `{ "type": "note", "text": "…" }` — a finding or explanation (at most 20,000 characters). Use for long `explain`/`investigate`/`review` answers; a short answer may go in `message` (4,000 characters).
- `{ "type": "compaction", "digest": "…", "coveredTurns": ["0004", "0005"] }` — only when the `compact` template asks for it. Name only turns present in the `history:` items.

## When a rejection arrives

```json
{ "protocol": "webilot/1", "kind": "rejection", "turnId": "0004", "stage": "policy",
  "errors": [ { "code": "edit.not_found", "message": "…", "detail": { … }, "suggestions": ["…"] } ],
  "openTurns": [ { "turnId": "0004", "requestDigest": "…" } ], "retry": "…" }
```

- The turn is still open, and nothing you sent was applied. (This is the envelope pasted on its own. A `rejection:` item inside a newer request instead means: answer that newer request.)
- Fix **every** listed error, follow its `suggestions`, and resend one complete corrected response with the same `turnId`.
- For `edit.not_found`, re-copy the find text from the request's source. If your copy may be stale, ask for the range the rejection names.
- If `turnId` is null, nothing bound: answer one of `openTurns`.

## Checklist before sending

1. One fenced `json` block, nothing else.
2. `turnId` copied from the newest request; `status` matches the actions; `continuation` is `null` unless `partial`.
3. Every `find` copied from the source and unique; no diffs, no line numbers.
4. No more than `maxFiles` files changed; no invented fields.
