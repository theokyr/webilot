/**
 * The extension host side of the chat. It holds no engine, no session, and no lock: the shared
 * Webilot host owns those, and this window is one of its clients. What lives here is only what
 * needs VS Code itself — native pickers, diff editors, the clipboard, context-menu gestures, and
 * which repository this window's chat follows.
 */
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";
import type {
  ChatState,
  ClientCommand,
  ClientQuery,
  CommandResult,
  Notice,
} from "@webilot/app/contract";
import { HostLink, type RepositoryRef } from "./host-link.js";
import { repositoriesIn } from "./repository.js";
import { selectionRange } from "./selection.js";
import { shell } from "./html.js";

/** Read-only preview documents for diff tabs. Nothing under this scheme can become dirty. */
const PREVIEW_SCHEME = "webilot-preview";
const VIEW_ID = "webilot.sidebar";
const ANCHOR_KEY = "webilot.anchor";

type FromWebview =
  | { type: "ready" }
  | { type: "command" | "query" | "writeClipboard" | "readClipboard"; id: number; payload: unknown }
  | { type: "native"; action: string; argument?: string };

export class WebilotController implements vscode.Disposable {
  private readonly link: HostLink;
  private readonly sinks = new Set<vscode.Webview>();
  private readonly previews = new Map<string, string>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly status: vscode.StatusBarItem;
  private repo?: RepositoryRef;
  private anchoring?: Promise<RepositoryRef | undefined>;
  private latest?: ChatState;
  private reason = "Starting Webilot…";

  constructor(private readonly context: vscode.ExtensionContext) {
    const out = vscode.Uri.joinPath(context.extensionUri, "out").fsPath;
    // VS Code's own runtime runs the bundled host, so no separate Node.js install is needed.
    this.link = new HostLink(
      [process.execPath, path.join(out, "host.cjs"), "--ui", path.join(out, "ui")],
      { ELECTRON_RUN_AS_NODE: "1", WEBILOT_HOST_MAIN: "1" },
    );
    this.link.replaced = (old) =>
      void vscode.window.showInformationMessage(
        `Webilot replaced an older host (pid ${old.pid}, started ${old.startedAt}) that this version could not talk to.`,
      );
    this.link.reopen = () => {
      if (this.repo) void this.link.open(this.repo.root).catch(() => undefined);
    };
    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    this.status.command = "webilot.pickRepository";
    this.disposables.push(
      this.status,
      vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, {
        provideTextDocumentContent: (uri) => this.previews.get(uri.path) ?? "",
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        // A removed folder may have held the anchor; anything else keeps following it.
        const root = this.repo?.root;
        const still = (vscode.workspace.workspaceFolders ?? []).some(
          (folder) => root && (root + path.sep).startsWith(folder.uri.fsPath + path.sep),
        );
        if (root && !still) void this.anchor(undefined, true);
      }),
    );
  }

  dispose(): void {
    this.link.unfollow();
    for (const disposable of this.disposables) disposable.dispose();
  }

  /* ── which repository this window follows ─────────────────────────────────────────────── */

  /**
   * Chooses the repository without asking: the one this window used last, else the active
   * editor's, else the first a workspace folder resolves to. A picker appears only when the
   * operator asks for one. The choice is remembered per workspace.
   */
  private anchor(preferred?: string, forget = false): Promise<RepositoryRef | undefined> {
    this.anchoring = (async () => {
      const stored = forget ? undefined : this.context.workspaceState.get<string>(ANCHOR_KEY);
      const active = vscode.window.activeTextEditor?.document.uri;
      const candidates = [
        ...(preferred ? [preferred] : []),
        ...(stored ? [stored] : []),
        ...(active?.scheme === "file" ? [active.fsPath] : []),
        ...(await this.workspaceCandidates()),
      ];
      for (const candidate of candidates) {
        try {
          return await this.follow(await this.link.open(candidate));
        } catch {
          /* not a repository, or gone: try the next candidate */
        }
      }
      this.reason = vscode.workspace.workspaceFolders?.length
        ? "No Git repository was found in this workspace. Open a file inside one, or run Webilot: Switch Repository…"
        : "Open a folder inside a Git repository to use Webilot.";
      this.publishDisconnected();
      return undefined;
    })().catch((cause: unknown) => {
      this.reason = `The Webilot host could not start: ${(cause as Error).message}`;
      this.publishDisconnected();
      return undefined;
    });
    return this.anchoring;
  }

  private async workspaceCandidates(): Promise<string[]> {
    const found: string[] = [];
    for (const folder of vscode.workspace.workspaceFolders ?? [])
      if (folder.uri.scheme === "file") found.push(...(await repositoriesIn(folder.uri.fsPath)));
    return found;
  }

  private async follow(repo: RepositoryRef): Promise<RepositoryRef> {
    if (this.repo?.id !== repo.id) {
      this.repo = repo;
      delete this.latest;
      await this.context.workspaceState.update(ANCHOR_KEY, repo.root);
      this.link.follow(
        repo.id,
        (state) => this.publish(state),
        (notice) => this.notify(notice),
      );
    }
    return repo;
  }

  private async current(): Promise<RepositoryRef | undefined> {
    return this.repo ?? (await (this.anchoring ?? this.anchor()));
  }

  /* ── webviews ──────────────────────────────────────────────────────────────────────────── */

  async resolveWebviewView(view: vscode.WebviewView): Promise<void> {
    this.attach(view.webview, view.onDidDispose);
    await this.current();
  }

  /** The same chat can render in the sidebar and in any number of editor tabs at once. */
  openInEditor(): void {
    const panel = vscode.window.createWebviewPanel(
      "webilot.chat",
      "Webilot Chat",
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false },
      { enableScripts: true, retainContextWhenHidden: true },
    );
    panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, "media", "webilot.svg");
    this.attach(panel.webview, panel.onDidDispose);
  }

  private attach(webview: vscode.Webview, onDispose: vscode.Event<void>): void {
    const ui = vscode.Uri.joinPath(this.context.extensionUri, "out", "ui");
    webview.options = { enableScripts: true, localResourceRoots: [ui] };
    webview.html = shell(
      webview.cspSource,
      webview.asWebviewUri(vscode.Uri.joinPath(ui, "ui.js")).toString(),
      webview.asWebviewUri(vscode.Uri.joinPath(ui, "ui.css")).toString(),
      randomUUID().replaceAll("-", ""),
    );
    webview.onDidReceiveMessage((message: FromWebview) => void this.receive(webview, message));
    this.sinks.add(webview);
    onDispose(() => this.sinks.delete(webview));
  }

  private publish(state: ChatState): void {
    this.latest = state;
    for (const webview of this.sinks) void webview.postMessage({ type: "state", state });
    this.status.text = state.repo
      ? `$(repo) ${state.repo.name} · ${state.repo.branch}${state.repo.dirty ? "*" : ""}`
      : "$(repo) Webilot";
    this.status.tooltip = state.repo
      ? `Webilot chat follows ${state.repo.root}. Click to switch repository.`
      : this.reason;
    this.status.show();
  }

  private publishDisconnected(): void {
    const state: ChatState = {
      type: "state",
      // A fresh instance each time, so the webview never discards it as an older version.
      instance: `disconnected:${Date.now()}`,
      version: 0,
      busy: false,
      connected: false,
      reason: this.reason,
      session: null,
      repo: null,
      pendingAsks: [],
      task: "",
      chips: [],
      criteria: [],
      systemPrompt: "",
      templates: [],
      preview: null,
      openTurns: [],
      transcriptRev: "",
      transcript: [],
      rejection: null,
      flags: [],
      handoffArmed: false,
    };
    this.publish(state);
  }

  private notify(notice: Notice): void {
    for (const webview of this.sinks) void webview.postMessage({ type: "notice", notice });
  }

  private async receive(webview: vscode.Webview, message: FromWebview): Promise<void> {
    if (message.type === "ready") {
      const repo = await this.current();
      if (this.latest) void webview.postMessage({ type: "state", state: this.latest });
      else if (!repo) this.publishDisconnected();
      return;
    }
    if (message.type === "native") return this.native(message.action, message.argument);
    const reply = (value?: unknown, error?: string): void =>
      void webview.postMessage({
        type: "reply",
        id: message.id,
        value,
        ...(error === undefined ? {} : { error }),
      });
    try {
      if (message.type === "writeClipboard") {
        await vscode.env.clipboard.writeText(String(message.payload));
        return reply(null);
      }
      if (message.type === "readClipboard") return reply(await vscode.env.clipboard.readText());
      const repo = await this.current();
      if (!repo) throw new Error(this.reason);
      if (message.type === "query")
        return reply(await this.link.query(repo.id, message.payload as ClientQuery));
      const command = message.payload as ClientCommand;
      // Review before the question: the diff tabs open, then the webview asks to apply.
      if (command.type === "applyPatch" && !command.confirmed)
        await this.openDiffs(repo).catch(() => undefined);
      reply(await this.link.command(repo.id, command));
    } catch (cause) {
      reply(undefined, (cause as Error).message);
    }
  }

  /**
   * A command from a native gesture rather than the webview: its confirmation is a native modal,
   * its copy goes to the clipboard, and its failure is a native error.
   */
  private async run(command: ClientCommand): Promise<CommandResult | undefined> {
    const repo = await this.current();
    if (!repo) {
      await vscode.window.showWarningMessage(this.reason);
      return undefined;
    }
    let result: CommandResult;
    try {
      result = await this.link.command(repo.id, command);
    } catch (cause) {
      await vscode.window.showErrorMessage(`Webilot: ${(cause as Error).message}`);
      return undefined;
    }
    if (result.copy !== undefined) await vscode.env.clipboard.writeText(result.copy);
    if (!result.ok) {
      await vscode.window.showErrorMessage(`Webilot: ${result.error}`);
      return result;
    }
    if (result.confirm) {
      const choice = await vscode.window.showWarningMessage(
        result.confirm.title,
        { modal: true, detail: result.confirm.detail },
        result.confirm.action,
      );
      if (choice === result.confirm.action) {
        const token = result.confirm.token;
        return this.run({
          ...command,
          confirmed: true,
          ...(token ? { token } : {}),
        } as ClientCommand);
      }
    }
    return result;
  }

  /* ── native gestures ───────────────────────────────────────────────────────────────────── */

  private async native(action: string, argument?: string): Promise<void> {
    switch (action) {
      case "attachFiles":
        return this.quickAttach();
      case "editSkills":
        return this.pickSkills();
      case "pickSession":
        return this.pickSession();
      case "pickRepository":
        return this.pickRepository();
      case "editTemplate":
        return this.pickTemplate();
      case "importSkill":
        return this.importSkill();
      case "openDiff": {
        const repo = await this.current();
        if (repo)
          await this.openDiffs(repo).catch((cause: Error) =>
            vscode.window.showErrorMessage(cause.message),
          );
        void argument;
        return;
      }
    }
  }

  async open(): Promise<void> {
    await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
    await this.current();
  }

  /** Opens this repository's chat in the browser console, on the same session. */
  async openInBrowser(): Promise<void> {
    const repo = await this.current();
    if (repo) await vscode.env.openExternal(vscode.Uri.parse(await this.link.url(repo.id)));
  }

  /**
   * Resolves a file through the host and offers to follow its repository, without a modal.
   * Used where the gesture is repository-bound (a skill) or no chat is followed yet.
   */
  private async sameRepository(file: string): Promise<boolean> {
    const repo = await this.current();
    let owner: RepositoryRef;
    try {
      owner = await this.link.open(file);
    } catch {
      await vscode.window.showWarningMessage(
        `${path.basename(file)} is not inside a Git repository.`,
      );
      return false;
    }
    if (repo && owner.id === repo.id) return true;
    const choice = await vscode.window.showInformationMessage(
      `${path.basename(file)} is in ${owner.name}; this chat follows ${repo?.name ?? "no repository"}.`,
      `Switch to ${owner.name}`,
    );
    if (!choice) return false;
    await this.follow(owner);
    return true;
  }

  /**
   * Whether an attach gesture has a chat to land in. A file from another repository or a plain
   * folder attaches to the current chat as read-only reference — the host decides that — so only
   * a chat that follows no repository yet falls back to offering the file's own.
   */
  private async attachable(file: string): Promise<boolean> {
    if (await this.current()) return true;
    return this.sameRepository(file);
  }

  /** Right-click in the editor: the exact lines under the cursor or selection. */
  async addEditorSelection(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== "file") {
      await vscode.window.showWarningMessage("Open a local file before adding lines to Webilot.");
      return;
    }
    const file = editor.document.uri.fsPath;
    if (!(await this.attachable(file))) return;
    const { start, end } = selectionRange(editor.selection);
    await this.run({ type: "attach", paths: [file], range: { start, end } });
    await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
  }

  /** Explorer, editor-tab, and editor context menus: files and whole folders. */
  async addToContext(uri?: vscode.Uri, uris?: vscode.Uri[]): Promise<void> {
    const targets = (uris?.length ? uris : uri ? [uri] : []).filter(
      (item) => item.scheme === "file",
    );
    const fallback = vscode.window.activeTextEditor?.document.uri;
    if (!targets.length && fallback?.scheme === "file") targets.push(fallback);
    if (!targets.length) {
      await vscode.window.showWarningMessage("Nothing local is selected to add to Webilot.");
      return;
    }
    if (!(await this.attachable(targets[0]!.fsPath))) return;
    await this.run({ type: "attach", paths: targets.map((target) => target.fsPath) });
    await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
  }

  /** Explorer context on a SKILL.md: attach the skill it defines. */
  async attachSkillFile(uri?: vscode.Uri): Promise<void> {
    if (!uri || path.basename(uri.fsPath) !== "SKILL.md") {
      await vscode.window.showWarningMessage("Right-click a SKILL.md file to attach its skill.");
      return;
    }
    if (!(await this.sameRepository(uri.fsPath))) return;
    const name = path.basename(path.dirname(uri.fsPath));
    const held = (this.latest?.chips ?? [])
      .filter((chip) => chip.kind === "skill")
      .map((chip) => chip.value);
    await this.run({ type: "setSkills", names: [...new Set([...held, name])] });
    await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
  }

  /** The composer's ＋ → Files: VS Code's own fuzzy quick pick, which handles any repository size. */
  private async quickAttach(): Promise<void> {
    const repo = await this.current();
    if (!repo) return;
    const { paths, selected } = await this.link.query(repo.id, { type: "allFiles" });
    const held = new Set(selected);
    const picked = await vscode.window.showQuickPick(
      paths.map((file) => ({ label: file, picked: held.has(file) })),
      {
        canPickMany: true,
        matchOnDescription: true,
        placeHolder: "Attach repository files — they are packed whole into the next message",
      },
    );
    if (picked) await this.run({ type: "syncFiles", paths: picked.map((item) => item.label) });
  }

  async pickSkills(): Promise<void> {
    const repo = await this.current();
    if (!repo) return;
    const skills = await this.link.query(repo.id, { type: "skills" });
    if (!skills.available.length) {
      const choice = await vscode.window.showInformationMessage(
        "This repository declares no skills (.github/skills/<name>/SKILL.md). Import one?",
        "Import a skill…",
      );
      if (choice) await this.importSkill();
      return;
    }
    const held = new Set(skills.selected.map((name) => name.toLowerCase()));
    const picked = await vscode.window.showQuickPick(
      skills.available.map((name) => ({ label: name, picked: held.has(name.toLowerCase()) })),
      { canPickMany: true, placeHolder: "Skills packed into every message this chat sends" },
    );
    if (picked) await this.run({ type: "setSkills", names: picked.map((item) => item.label) });
  }

  async pickSession(): Promise<void> {
    const repo = await this.current();
    if (!repo) return;
    const sessions = await this.link.query(repo.id, { type: "sessions" });
    type Item = vscode.QuickPickItem & { id?: string };
    const picked = await vscode.window.showQuickPick<Item>(
      [
        { label: "$(add) New session", description: "The current session stays on disk" },
        ...sessions.map((session) => ({
          label: `${session.current ? "$(check) " : ""}${session.label}`,
          description: session.description,
          id: session.id,
        })),
      ],
      { placeHolder: `Webilot sessions for ${repo.name}` },
    );
    if (!picked) return;
    await this.run(picked.id ? { type: "switchSession", id: picked.id } : { type: "newChat" });
  }

  async pickRepository(): Promise<void> {
    const seen = new Map<string, string>();
    for (const candidate of await this.workspaceCandidates())
      seen.set(candidate, path.basename(candidate));
    const active = vscode.window.activeTextEditor?.document.uri;
    for (const repo of await this.link.repos().catch(() => [])) seen.set(repo.root, repo.name);
    type Item = vscode.QuickPickItem & { root?: string };
    const items: Item[] = [...seen.entries()].map(([root, name]) => ({
      label: `${this.repo?.root === root ? "$(check) " : ""}${name}`,
      description: root,
      root,
    }));
    if (active?.scheme === "file")
      items.unshift({
        label: "$(file) Repository of the active editor",
        description: active.fsPath,
        root: active.fsPath,
      });
    items.push({ label: "$(folder-opened) Choose a folder…" });
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: "The repository this window's Webilot chat follows",
    });
    if (!picked) return;
    let target = picked.root;
    if (!target) {
      const chosen = await vscode.window.showOpenDialog({
        canSelectFolders: true,
        canSelectFiles: false,
      });
      target = chosen?.[0]?.fsPath;
    }
    if (!target) return;
    try {
      await this.follow(await this.link.open(target));
    } catch (cause) {
      await vscode.window.showErrorMessage(`Webilot: ${(cause as Error).message}`);
    }
  }

  private async pickTemplate(): Promise<void> {
    const templates = this.latest?.templates ?? [];
    const picked = await vscode.window.showQuickPick(
      templates.map((entry) => ({
        label: entry.selected ? `$(check) ${entry.id}` : entry.id,
        description: entry.selected ? "in use" : "",
        detail: entry.text,
        id: entry.id,
      })),
      { placeHolder: "Instruction text packed verbatim into every message this chat sends" },
    );
    if (picked && !templates.find((entry) => entry.id === picked.id)?.selected)
      await this.run({ type: "setTemplate", id: picked.id });
  }

  /** Copies a SKILL.md (or a folder holding one) into this repository's skill root. */
  async importSkill(): Promise<void> {
    const repo = await this.current();
    if (!repo) return;
    const chosen = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: "Import as a Webilot skill",
      title: "Pick a SKILL.md file, or a folder containing one",
    });
    const source = chosen?.[0];
    if (!source) return;
    const isDirectory = Boolean(
      (await vscode.workspace.fs.stat(source)).type & vscode.FileType.Directory,
    );
    if (!isDirectory && path.basename(source.fsPath) !== "SKILL.md") {
      await vscode.window.showErrorMessage("A skill is a SKILL.md file, or a folder holding one.");
      return;
    }
    const sourceDir = isDirectory ? source : vscode.Uri.file(path.dirname(source.fsPath));
    try {
      await vscode.workspace.fs.stat(vscode.Uri.joinPath(sourceDir, "SKILL.md"));
    } catch {
      await vscode.window.showErrorMessage("That folder holds no SKILL.md.");
      return;
    }
    const name = await vscode.window.showInputBox({
      prompt: "Skill name — becomes .github/skills/<name>/",
      value: path.basename(sourceDir.fsPath),
      validateInput: (value) =>
        /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)
          ? undefined
          : "Use letters, digits, dot, dash, and underscore",
    });
    if (!name) return;
    const destination = vscode.Uri.file(path.join(repo.root, ".github", "skills", name));
    let exists = false;
    try {
      await vscode.workspace.fs.stat(destination);
      exists = true;
    } catch {
      /* a new skill */
    }
    if (exists) {
      const choice = await vscode.window.showWarningMessage(
        `Skill ${name} already exists in this repository.`,
        { modal: true, detail: `Overwrite ${destination.fsPath}?` },
        "Overwrite",
      );
      if (choice !== "Overwrite") return;
    }
    await vscode.workspace.fs.copy(sourceDir, destination, { overwrite: true });
    const held = (this.latest?.chips ?? [])
      .filter((chip) => chip.kind === "skill")
      .map((chip) => chip.value);
    await this.run({ type: "setSkills", names: [...new Set([...held, name])] });
  }

  async importCopilotChat(): Promise<void> {
    await this.run({ type: "importCopilotChat" });
  }

  /**
   * One real VS Code diff per affected file: current worktree content on the left, the patched
   * result on the right, behind a read-only provider so no tab can become dirty.
   */
  private async openDiffs(repo: RepositoryRef): Promise<void> {
    const files = await this.link.query(repo.id, { type: "patchFiles" });
    if (!files.length) throw new Error("There is no reviewed patch to preview");
    this.previews.clear();
    const token = randomUUID();
    for (const [index, file] of files.entries()) {
      const right = vscode.Uri.from({
        scheme: PREVIEW_SCHEME,
        path: `/${token}/after/${file.path}`,
      });
      this.previews.set(right.path, file.after ?? "");
      let left: vscode.Uri;
      if (file.before === null) {
        left = vscode.Uri.from({ scheme: PREVIEW_SCHEME, path: `/${token}/before/${file.path}` });
        this.previews.set(left.path, "");
      } else left = vscode.Uri.file(path.join(repo.root, ...file.path.split("/")));
      await vscode.commands.executeCommand(
        "vscode.diff",
        left,
        right,
        `${file.path} · Webilot patch`,
        {
          preview: files.length === 1,
          preserveFocus: index > 0,
        },
      );
    }
  }
}
