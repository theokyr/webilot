# Webilot for Visual Studio Code / VSCodium

Webilot adds a coding-agent sidebar to VS Code and VSCodium. Compose a task, collect exact source ranges from the editor, and use shortcuts for the normal request, response, validation, and apply workflow. The extension embeds Webilot's application service, so the local harness remains the authority for sessions, evidence, protocol validation, and patch policy without terminal-command automation.

Select one or more lines in an editor and choose **Webilot: Add Lines to Context** from the context menu. Context and task state are persisted in Webilot's durable repository session.

The extension does not implement a second response parser, execute suggested commands, or bypass confirmation. **Review & apply** opens the complete accepted diff in an editor and requires an explicit modal operator action before the Webilot engine applies it.

## Turns

Building a request opens a turn; nothing else opens one. The **Open turns** list shows every outstanding turn with its age, attempt count, and destination label. Each row can re-copy its persisted request — which allocates no turn and re-runs the same disclosure gate — or discard it, after which a reply to that turn is rejected. Editing the task or the context leaves every open turn open.

**Import response** reports which turn the reply bound to. When an older turn resolves while a newer one is still open, the sidebar marks the resolution stale and names any path that turn authorized which is no longer in your context.

Every copy passes through the engine's shared `disclosure()` gate, so the modal reports the exact outbound byte count, the included source paths, a re-disclosure warning when a handoff is carried, and any secret-scan warnings. That gate is the same one the terminal and the web console use.

## Response actions

Accepted actions render as cards. Model-authored text — summaries, ask reasons, command purposes, argv, compaction digests, notes — is always labelled `· from web chat` and set apart, and is written into the DOM as text only. Suggested commands are marked inert; command asks state that the sidebar carries no execution authority. Locally derived facts (patch review, ask displays and statuses, covered turns, recorded compaction hashes) are shown unlabelled beside them.

Granting or denying an ask, running or attaching command output, arming a handoff, compacting, choosing a template, and editing acceptance criteria are deliberately not exposed here. Use the terminal UI or the web console for those; this sidebar renders their results.

## Prerequisites

- Visual Studio Code or VSCodium 1.95 or newer.
- Node.js 22 or newer and Git.

## Build and test

```sh
cd extensions/visual-studio-code
npm install
npm test
```

## Package and install locally

```sh
npm run package
codium --install-extension webilot-vscode.vsix --force
```

For Visual Studio Code, replace `codium` with `code`. Reload the editor, open a folder within a Git repository, and select the Webilot diamond in the Activity Bar.

## Development

Open this directory in VS Code or VSCodium and press F5 to launch an Extension Development Host. The bundled build output is `out/extension.cjs`; `npm run check` runs the tests and creates an installable VSIX.

## Integration boundary

The sidebar calls `createWebilot()` and the UI-independent engine directly. VS Code supplies editor selections, clipboard access, rendering, and operator confirmations; the shared engine owns session transitions, the open-turn set, raw evidence persistence, strict response validation, the outbound disclosure gate, patch checks, and patch application. The extension carries no secret-scan, disclosure, or patch policy of its own.
