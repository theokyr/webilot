# Webilot for Visual Studio Code / VSCodium

Webilot adds a coding-agent **chat sidebar** to VS Code and VSCodium, mirroring the web console: a transcript of every message and reply, and one composer at the bottom. The extension embeds Webilot's application service, so the local harness remains the authority for sessions, evidence, protocol validation, and patch policy without terminal-command automation.

## The chat

Each turn renders as a pair of bubbles: yours carries the task, the attached context chips with their token counts, the template, and the authorization line; the model's carries its status, summary, and one card per action. Sending passes the disclosure gate and copies the message to your clipboard — nothing is transmitted from the extension; you paste it into your web chat yourself. Once a message is out, the composer flips to a reply box: paste the model's reply (or press **⇤ Read clipboard**) and accept it. A refused reply shows the harness's refusal — stage, codes, and suggestions — under the box, keeps your text, and puts the copyable rejection notice on your clipboard when the model can act on it; the turn stays open and a corrected reply binds to it.

## Attaching context

Everything the next message carries is visible as chips above the composer, each removable; **× clear sources** drops every source selection at once. Sending consumes the source chips: the message you just copied carries those bytes, so the staging area starts empty for the next turn — whatever the reply's status — while skills, the answer style, and the system prompt stay attached to the chat. Retrying an open turn re-copies its persisted request and needs nothing re-staged.

- **Editor**: select lines, right-click → **Webilot: Add Lines to Context** for an exact range, or **Webilot: Add to Context** for the whole file.
- **Explorer**: right-click any file _or folder_ → **Webilot: Add to Context**. Folders expand to their tracked files, with a confirmation above 25.
- **Editor tab**: right-click a tab → **Webilot: Add to Context**.
- **Composer**: the **＋** menu offers a fuzzy multi-select over all tracked files, plus skills, acceptance criteria, the system prompt, the answer style, and handoff.

## Skills

Repository skills live at `.github/skills/<name>/SKILL.md` and are packed as instruction context — selecting one never authorizes a patch to its file.

- Right-click a `SKILL.md` in the explorer → **Webilot: Attach Skill**.
- Adding a `SKILL.md` through any _file_ gesture asks whether you meant the skill or the source file — attaching it as source is the one way to authorize the model to patch the skill itself, so nothing converts silently.
- **Webilot: Attach Skills…** (command palette or ＋ menu) toggles any discovered skill.
- **Webilot: Import Skill…** copies a `SKILL.md` — or a folder holding one — from anywhere on disk into this repository's `.github/skills/`, then attaches it.

## Context asks

When a reply asks for more context, every pending ask carries a working affordance in its card — and, so nothing needs a transcript scroll, a popover above the composer lists every pending ask with the same buttons and one **Grant all N files** action. A file ask offers **Grant** — grant-all grants every pending file ask in one click when there are several. A search ask offers **Search repository**, which runs the fixed-string `git grep` locally and lists its hits both on the card and in the popover; the hit list persists on the session and travels with the next message as a coordinates-only evidence item (an empty result travels as an explicit no-match answer), and clicking a hit additionally grants that exact `path:line` coordinate as source. Every pending ask, command asks included, offers **Deny…** with a typed reason that is carried forward so the chat stops re-asking. Granted files travel with the next message you send.

## Patches

A reply carrying a patch shows a card with the harness's verified review beside the model's own summary. **Review & apply** and **Open diff** open a real VS Code diff per affected file — current worktree content against the patched result, computed by `git apply` in a disposable staging directory. The right side is read-only; no tab can become dirty and nothing touches the worktree until you confirm the modal, after which the engine applies the exact reviewed patch. Suggested commands stay inert in every configuration, and command asks state that the sidebar carries no execution authority; attach command output from the terminal or the web console.

## Where the chat lives

The view starts in the Activity Bar. To sit it opposite the explorer like Copilot Chat or Claude Code — explorer, file, and Webilot all visible at once — open the secondary side bar (`Ctrl+Alt+B`) and drag the Webilot icon into it; VS Code remembers the placement permanently. There is no manifest key for defaulting a third-party view there.

**Webilot: Open Chat as Editor Tab** renders the same chat as a normal editor tab, dockable into any split; the sidebar and any number of tabs stay in sync, since every rendering is a projection of the same engine.

## Repositories and sessions

The chat is **anchored to one repository**, and the anchor never moves by itself: focusing a file from another repository, or a multi-root workspace holding several repositories, never retargets the chat. The header's repository pill shows the anchor and its branch; click it (or run **Webilot: Switch Repository…**) to move the anchor explicitly. Attach gestures always target the anchored repository — a file from a different repository is refused with both names shown, never silently attached to a session elsewhere.

The header also names the current session; click it (or run **Webilot: Switch Session…**) to switch between the anchored repository's sessions or start a new one. Sessions belong to their repository, live under `~/.webilot`, nothing is deleted by switching, and a session held open by another process refuses the switch rather than stealing its lock.

## Rendering

Model prose — summaries, messages, notes, ask reasons, continuations — is pretty-printed through a small markdown renderer that builds DOM nodes directly and never assigns `innerHTML`: raw HTML in a reply stays visible as literal text, links render as label plus visible URL rather than live anchors, and literal artifacts such as argument vectors stay byte-exact plain text.

## Prerequisites

- Visual Studio Code or VSCodium 1.95 or newer.
- Node.js 22 or newer and Git.

## Build and test

The extension is an npm workspace of the repository, so one `npm install` at the root installs everything it needs, `@types/vscode` included. Workspace packages resolve to their TypeScript sources through the `source` export condition, so typechecking, testing and bundling the extension need no prior monorepo build, and the repository's own pinned TypeScript is the one that runs. From the repository root:

```sh
npm install           # once; installs every workspace
npm run vsc:test      # run the extension's tests
npm run vsc:package   # produce webilot-vscode.vsix
npm run vsc:install   # package, then install into codium (or code) from PATH
npm run vsc:install -- code            # target a specific editor from PATH
npm run vsc:install -- codium code    # or several
npm run vsc:install -- /opt/vscode-insiders/bin/code-insiders   # or a concrete CLI binary
```

A path target lets an extracted-but-not-installed build receive the extension — point at the `bin/` CLI shim inside it (on Windows, the `.cmd` file, e.g. `C:\tools\VSCode-insiders\bin\code-insiders.cmd`).

The same scripts exist inside `extensions/visual-studio-code` as `npm test` / `npm run package`. To install by hand:

```sh
codium --install-extension extensions/visual-studio-code/webilot-vscode.vsix --force
```

For Visual Studio Code, replace `codium` with `code`. Reload the editor, open a folder within a Git repository, and select the Webilot diamond in the Activity Bar.

## Development

Open this directory in VS Code or VSCodium and press F5 to launch an Extension Development Host. The host bundle is `out/extension.cjs` and the webview bundle is `out/webview.js`; `npm run check` runs the tests and creates an installable VSIX.

## Integration boundary

The sidebar calls `createWebilot()` and the UI-independent engine directly. VS Code supplies editor selections, clipboard access, rendering, and operator confirmations; the shared engine owns session transitions, the open-turn set, raw evidence persistence, strict response validation, the outbound disclosure gate, patch checks, and patch application. The extension carries no secret-scan, disclosure, or patch policy of its own, and the webview writes every model-authored string into the DOM as text, labelled `from web chat`.
