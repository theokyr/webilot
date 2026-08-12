/**
 * The extension host side of the sidebar chat.
 *
 * It owns the engines (one per repository root), turns webview gestures into engine calls, and
 * publishes ChatState snapshots back. Every outbound copy passes a native modal disclosure gate,
 * mirroring the web console's dock: the same wording, the same refusal to imply a sandbox, and
 * the same rule that only an explicit operator gesture moves bytes or touches the worktree.
 */
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  importForeignSessions,
  normalizeRepositoryPath,
  selectionLabel,
  templates,
  type Engine,
} from "@webilot/core";
import { CopilotChatSource, SessionStore, createWebilot } from "@webilot/infra";
import { previewPatch } from "./patch-preview.js";
import type { ChatState, HostMessage, RejectionView, TemplateView } from "./protocol.js";
import { isWebviewCommand, type WebviewCommand } from "./protocol.js";
import { findGitRoot } from "./repository.js";
import { selectionRange } from "./selection.js";
import { buildTranscript, diffStats } from "./transcript.js";
import { shell } from "./webview/html.js";

/** Read-only preview documents for diff tabs. Nothing under this scheme can become dirty. */
const PREVIEW_SCHEME = "webilot-preview";

const VIEW_ID = "webilot.sidebar";
type SessionState = Engine["state"];
type SourceSelection = Parameters<Engine["addSelection"]>[0];
type Refusal = NonNullable<SessionState["askLedger"][number]["refusal"]>;

const REFUSALS: { value: Refusal; detail: string }[] = [
  { value: "declined", detail: "You are simply not granting this" },
  { value: "not_found", detail: "No such file exists here" },
  { value: "unsafe_path", detail: "The path itself should not be disclosed" },
  { value: "too_large", detail: "Attaching it would not fit sensibly" },
  { value: "budget", detail: "The context budget has no room for it" },
  { value: "duplicate", detail: "It is already in context" },
];

/**
 * Every distinct Git repository the current workspace folders resolve to. Multi-root
 * workspaces can hold several; the chat anchors to exactly one of them at a time.
 */
async function workspaceRepositories(): Promise<{ name: string; root: string }[]> {
  const found = new Map<string, string>();
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (folder.uri.scheme !== "file") continue;
    const root = await findGitRoot(folder.uri.fsPath);
    if (root && !found.has(root)) found.set(root, folder.name);
  }
  return [...found.entries()].map(([root, name]) => ({ name, root }));
}

export class WebilotController implements vscode.Disposable {
  private readonly engines = new Map<string, Promise<Engine>>();
  /** Turn artifacts are write-once — an identifier is never reused — so this can never go stale. */
  private readonly artifacts = new Map<string, string>();
  /** Content behind webilot-preview: diff tabs read from here and can never be saved. */
  private readonly previews = new Map<string, string>();
  private readonly providerRegistration: vscode.Disposable;
  /** Every live rendering of the chat: the sidebar view and any editor-tab panels. */
  private readonly sinks = new Set<vscode.Webview>();
  private view: vscode.WebviewView | undefined;
  private busy = false;
  private publishVersion = 0;
  private disconnectReason = "Open a Git repository to begin.";
  /**
   * The repository this chat is anchored to. Set once when the first engine opens and changed
   * only by the explicit Switch Repository gesture — never by editor focus, never by where an
   * attached file happens to live. The repository is the session anchor: a session belongs to
   * exactly one repository, and silently retargeting it would attach context to, and authorize
   * patches against, a repository the operator never chose.
   */
  private pinnedRoot: string | undefined;

  constructor(private readonly extensionUri: vscode.Uri) {
    this.providerRegistration = vscode.workspace.registerTextDocumentContentProvider(
      PREVIEW_SCHEME,
      { provideTextDocumentContent: (uri) => this.previews.get(uri.path) ?? "" },
    );
  }

  dispose(): void {
    this.providerRegistration.dispose();
    // Disposal is synchronous and the host may exit immediately afterwards, so the
    // lock is dropped synchronously rather than in a promise that may never run.
    for (const pending of this.engines.values())
      void pending.then(
        (engine) => engine.store.releaseSync(),
        () => undefined,
      );
    this.engines.clear();
  }

  /* ── webview lifecycle ─────────────────────────────────────────────────────────────────── */

  async resolveWebviewView(view: vscode.WebviewView): Promise<void> {
    this.view = view;
    this.attach(view.webview, view.onDidDispose);
    await this.publish();
  }

  /** The same chat can render in the sidebar and in any number of editor tabs at once. */
  async openInEditor(): Promise<void> {
    const panel = vscode.window.createWebviewPanel(
      "webilot.chat",
      "Webilot Chat",
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false },
      { enableScripts: true, retainContextWhenHidden: true },
    );
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, "media", "webilot.svg");
    this.attach(panel.webview, panel.onDidDispose);
    await this.publish();
  }

  private attach(webview: vscode.Webview, onDispose: vscode.Event<void>): void {
    webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "out")],
    };
    const script = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "out", "webview.js"),
    );
    webview.html = shell(webview.cspSource, script.toString(), randomUUID().replaceAll("-", ""));
    webview.onDidReceiveMessage((message: unknown) => void this.receiveMessage(message));
    this.sinks.add(webview);
    onDispose(() => this.sinks.delete(webview));
  }

  private send(message: HostMessage): void {
    for (const webview of this.sinks) void webview.postMessage(message);
  }

  private notice(text: string, tone: "ok" | "warn" | "danger" = "ok"): void {
    this.send({ type: "notice", text, tone });
  }

  /* ── commands ──────────────────────────────────────────────────────────────────────────── */

  async open(): Promise<void> {
    const engine = await this.activeEngine();
    if (!engine) return;
    await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
    await this.publish(engine);
  }

  /** Right-click in the editor: the exact lines under the cursor or selection. */
  async addEditorSelection(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== "file") {
      await vscode.window.showWarningMessage("Open a local file before adding lines to Webilot.");
      return;
    }
    const located = await this.locate(editor.document.uri);
    if (!located) return;
    const engine = await this.engineForAttach(located.root);
    if (!engine) return;
    const { start, end } = selectionRange(editor.selection);
    await this.run(async () => {
      await this.select(engine, { path: located.relative, start, end });
      await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
      this.notice(`Attached ${located.relative}:${start}${end === start ? "" : `-${end}`}`);
      await this.publish(engine);
    });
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
    const first = await this.locate(targets[0]!);
    if (!first) return;
    const engine = await this.engineForAttach(first.root);
    if (!engine) return;
    await this.run(async () => {
      const paths: string[] = [];
      for (const target of targets) {
        const located = await this.locate(target, engine.root);
        if (!located) continue;
        const kind = await vscode.workspace.fs.stat(target);
        if (kind.type & vscode.FileType.Directory) {
          const prefix = `${located.relative}/`;
          const all = await engine.repository.listFiles(engine.root);
          paths.push(...all.filter((file) => file.startsWith(prefix)));
        } else paths.push(located.relative);
      }
      if (!paths.length) throw new Error("The selection contains no repository files");
      const routed = await this.routeSkillFiles(engine, paths);
      if (routed.length > 25) {
        const choice = await vscode.window.showWarningMessage(
          `Attach ${routed.length} files to Webilot context?`,
          {
            modal: true,
            detail:
              "Every attached file is packed whole into the next message and authorizes patches to itself.",
          },
          "Attach all",
        );
        if (choice !== "Attach all") return;
      }
      let added = 0;
      for (const file of routed) added += await this.select(engine, { path: file });
      await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
      if (routed.length)
        this.notice(
          added ? `Attached ${added} file(s)` : "Everything in that selection was already attached",
        );
      await this.publish(engine);
    });
  }

  /** Explorer context on a SKILL.md: attach the skill it defines. */
  async attachSkillFile(uri?: vscode.Uri): Promise<void> {
    if (!uri || path.basename(uri.fsPath) !== "SKILL.md") {
      await vscode.window.showWarningMessage("Right-click a SKILL.md file to attach its skill.");
      return;
    }
    const located = await this.locate(uri);
    if (!located) return;
    const engine = await this.engineForAttach(located.root);
    if (!engine) return;
    const name = path.basename(path.dirname(uri.fsPath));
    await this.run(async () => {
      const canonical = await engine.addSkill(name).catch((cause: unknown) => {
        if (String(cause).includes("already selected")) return name;
        throw cause;
      });
      await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
      this.notice(`Skill ${canonical} attached`);
      await this.publish(engine);
    });
  }

  /** A multi-select over everything skill discovery finds; the diff is applied. */
  async pickSkills(): Promise<void> {
    const engine = await this.activeEngine();
    if (!engine) return;
    const available = await engine.context.discoverSkills(engine.root, engine.skillRoots);
    if (!available.length) {
      const choice = await vscode.window.showInformationMessage(
        "This repository declares no skills (.github/skills/<name>/SKILL.md). Import one?",
        "Import a skill…",
      );
      if (choice) await this.importSkill();
      return;
    }
    const selected = new Set(engine.state.selectedSkills.map((name) => name.toLowerCase()));
    const picked = await vscode.window.showQuickPick(
      available.map((name) => ({ label: name, picked: selected.has(name.toLowerCase()) })),
      {
        canPickMany: true,
        placeHolder: "Skills packed into every message this chat sends",
      },
    );
    if (!picked) return;
    await this.run(async () => {
      const wanted = new Set(picked.map((item) => item.label.toLowerCase()));
      for (const name of engine.state.selectedSkills.filter(
        (name) => !wanted.has(name.toLowerCase()),
      ))
        await engine.removeSkill(name);
      for (const name of picked
        .map((item) => item.label)
        .filter((name) => !selected.has(name.toLowerCase())))
        await engine.addSkill(name);
      await this.publish(engine);
    });
  }

  /** Every session recorded for this repository, newest first, with new-session on top. */
  async pickSession(): Promise<void> {
    const engine = await this.activeEngine();
    if (!engine) return;
    const summaries = await engine.store.summaries();
    const current = engine.hasSession() ? engine.state.sessionId : undefined;
    type Item = vscode.QuickPickItem & { id?: string };
    const items: Item[] = [
      { label: "$(add) New session", description: "The current session stays on disk" },
      ...summaries.map((summary): Item => {
        const state = summary.state;
        return {
          label: `${summary.sessionId === current ? "$(check) " : ""}${summary.name ?? summary.sessionId.slice(0, 8)}`,
          description: state
            ? [
                state.task ? state.task.slice(0, 60) : "no task yet",
                `turn ${state.nextTurn}`,
                state.updatedAt?.slice(0, 16).replace("T", " "),
              ]
                .filter(Boolean)
                .join(" · ")
            : `unreadable: ${summary.loadError ?? "unknown"}`,
          id: summary.sessionId,
        };
      }),
    ];
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: "Webilot sessions for this repository",
    });
    if (!picked) return;
    await this.run(async () => {
      if (!picked.id) await engine.newSession();
      else if (picked.id !== current) await engine.switchSession(picked.id);
      await this.publish(engine);
    });
  }

  /** Copies a SKILL.md (or a folder holding one) into this repository's skill root. */
  async importSkill(): Promise<void> {
    const engine = await this.activeEngine();
    if (!engine) return;
    const chosen = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: "Import as a Webilot skill",
      title: "Pick a SKILL.md file, or a folder containing one",
    });
    const source = chosen?.[0];
    if (!source) return;
    const stat = await vscode.workspace.fs.stat(source);
    const isDirectory = Boolean(stat.type & vscode.FileType.Directory);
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
    const suggested = path.basename(sourceDir.fsPath);
    const name = await vscode.window.showInputBox({
      prompt: "Skill name — becomes .github/skills/<name>/",
      value: suggested,
      validateInput: (value) =>
        /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)
          ? undefined
          : "Use letters, digits, dot, dash, and underscore",
    });
    if (!name) return;
    const destination = vscode.Uri.file(path.join(engine.root, ".github", "skills", name));
    let exists = false;
    try {
      await vscode.workspace.fs.stat(destination);
      exists = true;
    } catch {
      /* new skill */
    }
    if (exists) {
      const choice = await vscode.window.showWarningMessage(
        `Skill ${name} already exists in this repository.`,
        { modal: true, detail: `Overwrite ${destination.fsPath}?` },
        "Overwrite",
      );
      if (choice !== "Overwrite") return;
    }
    await this.run(async () => {
      await vscode.workspace.fs.copy(sourceDir, destination, { overwrite: true });
      const canonical = await engine.addSkill(name).catch((cause: unknown) => {
        if (String(cause).includes("already selected")) return name;
        throw cause;
      });
      await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
      this.notice(`Skill ${canonical} imported and attached`);
      await this.publish(engine);
    });
  }

  /**
   * Converts GitHub Copilot Chat conversations recorded for the anchored repository into
   * Webilot sessions. Idempotent by provenance: a conversation already imported is skipped, so
   * running it again after new Copilot chats picks up only what is new. The import writes new
   * sessions through its own store instance and never touches the session this chat holds.
   */
  async importCopilotChat(): Promise<void> {
    const engine = await this.activeEngine();
    if (!engine) return;
    await this.run(async () => {
      const source = new CopilotChatSource();
      const foreign = await source.discover(engine.root);
      if (!foreign.length) {
        await vscode.window.showInformationMessage(
          `No ${source.label} conversations were found for ${path.basename(engine.root)} in the VS Code profiles on this machine.`,
        );
        return;
      }
      // A fresh store: the engine's own store holds the open session's writer lock, and the
      // import must neither trip over it nor release it.
      const store = new SessionStore(engine.root);
      const report = await importForeignSessions(store, foreign, path.basename(engine.root));
      const parts = [
        `${report.imported.length} imported`,
        ...(report.skippedExisting ? [`${report.skippedExisting} already imported`] : []),
        ...(report.skippedEmpty ? [`${report.skippedEmpty} empty skipped`] : []),
      ];
      const message = `${source.label}: ${parts.join(", ")}.`;
      this.notice(message);
      await vscode.window.showInformationMessage(
        `Webilot — ${message}${report.imported.length ? " Find them under Switch Session…" : ""}`,
      );
      await this.publish(engine);
    });
  }

  /* ── engines ───────────────────────────────────────────────────────────────────────────── */

  private engine(root: string): Promise<Engine> {
    this.pinnedRoot = root;
    const existing = this.engines.get(root);
    if (existing) return existing;
    const created = createWebilot(root);
    this.engines.set(root, created);
    created.catch(() => this.engines.delete(root));
    return created;
  }

  /**
   * The engine of the pinned repository. Once pinned, nothing rederives the repository from
   * editor focus: the anchor moves only through pickRepository. The first call pins whatever
   * the workspace resolves to, asking when a multi-root workspace holds several repositories.
   */
  private async activeEngine(): Promise<Engine | undefined> {
    if (this.pinnedRoot) return this.engine(this.pinnedRoot);
    const repositories = await workspaceRepositories();
    if (!repositories.length) {
      this.disconnectReason = vscode.workspace.workspaceFolders?.length
        ? "Webilot needs the workspace to be inside a Git repository."
        : "Open a folder or workspace before starting Webilot.";
      await vscode.window.showWarningMessage(this.disconnectReason);
      return undefined;
    }
    if (repositories.length === 1) return this.engine(repositories[0]!.root);
    const picked = await vscode.window.showQuickPick(
      repositories.map((repo) => ({ label: repo.name, description: repo.root, root: repo.root })),
      { placeHolder: "Anchor Webilot to a repository — sessions and context belong to it" },
    );
    return picked ? this.engine(picked.root) : undefined;
  }

  /** The pinned engine, or the sole unambiguous workspace repository. Never asks, never guesses. */
  private async activeEngineSilently(): Promise<Engine | undefined> {
    if (this.pinnedRoot) return this.engine(this.pinnedRoot);
    const repositories = await workspaceRepositories();
    if (repositories.length === 1) return this.engine(repositories[0]!.root);
    if (repositories.length > 1)
      this.disconnectReason =
        "Several repositories are open. Anchor the chat with Webilot: Switch Repository…";
    return undefined;
  }

  /** The only gesture that moves the anchor. Everything else targets the pinned repository. */
  async pickRepository(): Promise<void> {
    const repositories = await workspaceRepositories();
    if (!repositories.length) {
      await vscode.window.showWarningMessage("No Git repository is open in this workspace.");
      return;
    }
    type Item = vscode.QuickPickItem & { root: string };
    const picked = await vscode.window.showQuickPick(
      repositories.map((repo): Item => ({
        label: `${repo.root === this.pinnedRoot ? "$(check) " : ""}${repo.name}`,
        description: repo.root,
        detail:
          repo.root === this.pinnedRoot
            ? "The current anchor"
            : "Switching keeps this repository's own sessions; nothing moves between repositories",
        root: repo.root,
      })),
      { placeHolder: "Anchor Webilot to a repository — the chat, its sessions, and its context" },
    );
    if (!picked || picked.root === this.pinnedRoot) return;
    await this.run(async () => {
      const engine = await this.engine(picked.root);
      await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
      this.notice(`Anchored to ${path.basename(picked.root)}.`);
      await this.publish(engine);
    });
  }

  /**
   * The engine an attach gesture targets, derived from the pinned anchor — never from where
   * the file lives. A file from another repository is refused with both names on the table,
   * because silently opening a session on that other repository is exactly the breakage the
   * anchor exists to prevent. The first attach in an unpinned window pins the file's own
   * repository: that gesture is unambiguous about where the operator is working.
   */
  private async engineForAttach(fileRoot: string): Promise<Engine | undefined> {
    if (!this.pinnedRoot || this.pinnedRoot === fileRoot) return this.engine(fileRoot);
    const choice = await vscode.window.showWarningMessage(
      `That file lives in ${path.basename(fileRoot)}, but this chat is anchored to ${path.basename(this.pinnedRoot)}.`,
      {
        modal: true,
        detail:
          "Context and sessions belong to the anchored repository. Switch the anchor first if you meant to work there; nothing was attached.",
      },
      "Switch repository…",
    );
    if (choice === "Switch repository…") await this.pickRepository();
    return undefined;
  }

  /** Repository root and repo-relative path for a URI, or a shown warning and undefined. */
  private async locate(
    uri: vscode.Uri,
    expectedRoot?: string,
  ): Promise<{ root: string; relative: string } | undefined> {
    const root = await findGitRoot(
      (await vscode.workspace.fs.stat(uri)).type & vscode.FileType.Directory
        ? uri.fsPath
        : path.dirname(uri.fsPath),
    );
    if (!root || (expectedRoot && root !== expectedRoot)) {
      await vscode.window.showWarningMessage(
        `Not inside ${expectedRoot ? "the active" : "a"} Git repository: ${uri.fsPath}`,
      );
      return undefined;
    }
    const relative = path.relative(root, uri.fsPath).split(path.sep).join("/");
    if (relative === "") return { root, relative: "" };
    if (relative === ".." || relative.startsWith("../")) {
      await vscode.window.showErrorMessage("Only repository files can be added to Webilot.");
      return undefined;
    }
    return { root, relative };
  }

  /**
   * A SKILL.md picked as a file is usually meant as a skill, so the gesture asks. Attaching it
   * as source stays possible on purpose: that is the one way to authorize patching the skill
   * itself, and core must never convert silently. Returns the paths that proceed as source;
   * Escape drops the skill files from the gesture entirely.
   */
  private async routeSkillFiles(engine: Engine, paths: string[]): Promise<string[]> {
    const pattern = /^\.github\/skills\/([^/]+)\/SKILL\.md$/;
    const names = paths.flatMap((path) => pattern.exec(path)?.[1] ?? []);
    if (!names.length) return paths;
    const others = paths.filter((path) => !pattern.test(path));
    const picked = await vscode.window.showQuickPick(
      [
        {
          label: `Attach as skill${names.length > 1 ? "s" : ""} (Recommended)`,
          description: "Instructions packed into every message; authorizes no patch",
          route: "skill" as const,
        },
        {
          label: "Attach as source",
          description: "Lets the model read and patch the skill file itself",
          route: "source" as const,
        },
      ],
      { placeHolder: `${names.join(", ")} — a SKILL.md is usually attached as a skill` },
    );
    if (!picked) return others;
    if (picked.route === "source") return paths;
    for (const name of names)
      await engine.addSkill(name).catch((cause: unknown) => {
        if (!String(cause).includes("already selected")) throw cause;
      });
    this.notice(`Skill${names.length > 1 ? "s" : ""} ${names.join(", ")} attached`);
    return others;
  }

  /** Adds one selection, treating "already selected" as done. Returns how many were added. */
  private async select(engine: Engine, selection: SourceSelection): Promise<number> {
    try {
      await engine.addSelection(selection);
      return 1;
    } catch (cause) {
      if (String(cause).includes("already selected")) return 0;
      throw cause;
    }
  }

  private async run(operation: () => Promise<void>): Promise<void> {
    if (this.busy) {
      await vscode.window.showWarningMessage("Webilot is still working on the previous action.");
      return;
    }
    this.busy = true;
    await this.publish();
    try {
      await operation();
    } catch (error) {
      await vscode.window.showErrorMessage(`Webilot: ${(error as Error).message}`);
    } finally {
      this.busy = false;
      await this.publish();
    }
  }

  /* ── webview gestures ──────────────────────────────────────────────────────────────────── */

  private async receiveMessage(value: unknown): Promise<void> {
    if (!isWebviewCommand(value)) return;
    const message: WebviewCommand = value;
    if (message.type === "ready") return this.publish();
    if (message.type === "attachFiles") return this.quickAttach();
    if (message.type === "editSkills") return this.pickSkills();
    if (message.type === "importSkill") return this.importSkill();
    if (message.type === "pickSession") return this.pickSession();
    if (message.type === "pickRepository") return this.pickRepository();
    if (message.type === "editTemplate") return this.pickTemplate();
    if (message.type === "readClipboard") {
      this.send({ type: "clipboard", text: await vscode.env.clipboard.readText() });
      return;
    }
    await this.run(async () => {
      const engine = await this.activeEngine();
      if (!engine) return;
      switch (message.type) {
        case "send": {
          // Re-sending an unchanged task must not rewrite it: saving a task clears any carried
          // continuation, and an operator who only wanted the bytes again did not ask for that.
          if (message.text && message.text !== engine.state.task)
            await engine.setTask(message.text);
          await this.buildGate(engine);
          break;
        }
        case "accept":
          await this.accept(engine, message.raw);
          break;
        case "setCriteria":
          await engine.setCriteria(message.lines);
          break;
        case "setSystemPrompt":
          await engine.setSystemPrompt(message.text);
          break;
        case "removeChip":
          if (message.kind === "skill") await engine.removeSkill(message.value);
          else await engine.removeSelection(message.value);
          break;
        case "copyTurn":
          await this.copyGate(engine, message.turnId);
          break;
        case "discardTurn":
          await this.discard(engine, message.turnId);
          break;
        case "applyPatch":
          await this.applyPatch(engine);
          break;
        case "openDiff":
          await this.openDiff(engine, message.turnId);
          break;
        case "grantAsk":
          await engine.grantAsk(message.id);
          this.notice("Granted. The file is attached and will travel with the next message.");
          break;
        case "grantAllAsks": {
          const { granted, failed } = await engine.grantAllAsks();
          this.notice(
            [
              `Granted ${granted.length} file ask(s); they travel with the next message.`,
              ...failed.map((miss) => `Could not grant ${miss.display}: ${miss.error}`),
            ].join(" "),
            failed.length ? "warn" : "ok",
          );
          break;
        }
        case "searchAsk": {
          const hits = await engine.searchAsk(message.id);
          this.notice(
            hits.length
              ? `${hits.length} hit(s). They travel with the next message as coordinates; attach one as source, or deny the ask.`
              : "No hits in this repository. The no-match answer travels with the next message; denying with not_found also tells the chat.",
            hits.length ? "ok" : "warn",
          );
          break;
        }
        case "grantAskHit":
          await engine.grantAsk(message.id, {
            path: message.path,
            start: message.line,
            end: message.line,
          });
          this.notice(
            `Granted ${message.path}:${message.line}. It travels with the next message; widen it from the editor if one line is too little.`,
          );
          break;
        case "denyAsk":
          await this.denyAsk(engine, message.id);
          break;
        case "clearContext":
          await engine.clearSelections();
          this.notice("Source context cleared. Skills stay; manage them from the ＋ menu.");
          break;
        case "copyRejection":
          await this.copyRejection(engine);
          break;
        case "dismissRejection":
          await engine.clearRejection();
          break;
        case "newChat":
          await this.newChat(engine);
          break;
        case "armHandoff":
          await engine.armHandoff(message.on);
          this.notice(
            message.on
              ? "Handoff armed. The next message carries a digest of this session for a fresh conversation."
              : "Handoff disarmed.",
          );
          break;
      }
      await this.publish(engine);
    });
  }

  /** The composer's ＋ → Files and lines: a fuzzy multi-pick over tracked repository files. */
  private async quickAttach(): Promise<void> {
    const engine = await this.activeEngine();
    if (!engine) return;
    const all = await engine.repository.listFiles(engine.root);
    const attached = new Set(engine.state.selections.map((s) => normalizeRepositoryPath(s.path)));
    const picked = await vscode.window.showQuickPick(
      all.map((file) => ({ label: file, picked: attached.has(file) })),
      {
        canPickMany: true,
        matchOnDescription: true,
        placeHolder: "Attach repository files — they are packed whole and authorize patches",
      },
    );
    if (!picked) return;
    await this.run(async () => {
      const wanted = new Set(picked.map((item) => item.label));
      // Whole-file picks only manage whole-file selections; line ranges stay untouched.
      for (const selection of [...engine.state.selections])
        if (selection.start === undefined && !wanted.has(normalizeRepositoryPath(selection.path)))
          await engine.removeSelection(selectionLabel(selection));
      const fresh = picked.map((item) => item.label).filter((file) => !attached.has(file));
      const routed = await this.routeSkillFiles(engine, fresh);
      let added = 0;
      for (const file of routed) added += await this.select(engine, { path: file });
      if (added) this.notice(`Attached ${added} file(s)`);
      await this.publish(engine);
    });
  }

  private async pickTemplate(): Promise<void> {
    const engine = await this.activeEngine();
    if (!engine) return;
    const current = engine.state.template;
    const picked = await vscode.window.showQuickPick(
      Object.entries(templates).map(([id, text]) => ({
        label: id === current ? `$(check) ${id}` : id,
        description: id === current ? "in use" : "",
        detail: text,
        id: id as keyof typeof templates,
      })),
      { placeHolder: "Instruction text packed verbatim into every message this chat sends" },
    );
    if (!picked || picked.id === current) return;
    await this.run(async () => {
      const engine2 = await this.activeEngine();
      if (!engine2) return;
      await engine2.setTemplate(picked.id);
      if (picked.id === "compact")
        this.notice(
          "This chat is set to ask for a compaction. Send it, paste the digest back, then pick your usual style again.",
          "warn",
        );
      await this.publish(engine2);
    });
  }

  private async denyAsk(engine: Engine, id: string): Promise<void> {
    const picked = await vscode.window.showQuickPick(
      REFUSALS.map((entry) => ({ label: entry.value, detail: entry.detail })),
      { placeHolder: "Why is this refused? The reason is carried so the model stops asking." },
    );
    if (!picked) return;
    await engine.denyAsk(id, picked.label as Refusal);
  }

  /* ── gates: the only paths bytes take to the clipboard ─────────────────────────────────── */

  /**
   * The disclosure gate before building and copying a new message, derived from the same
   * packing preview the web console shows. Confirming builds the turn and writes the clipboard.
   */
  private async buildGate(engine: Engine): Promise<void> {
    const preview = await engine.previewRequest();
    const armed = engine.state.handoff?.armed === true;
    const detail = [
      `${preview.bytes} bytes go to a shared clipboard every application here can read, and then into an untrusted web chat provider you do not control.`,
      ...(armed
        ? [
            "A handoff is armed: this re-discloses prior task text, notes, and paths to a conversation that has never seen them.",
          ]
        : []),
      "",
      `Included (${preview.included.length}): ${preview.included.map((x) => x.label).join(", ")}`,
      ...(preview.omitted.length
        ? [
            `Omitted whole for budget (${preview.omitted.length}): ${preview.omitted.map((x) => x.label).join(", ")}`,
          ]
        : []),
      `Patch authorization: ${preview.allowedPaths.join(", ") || "none — a reply may not patch anything"}`,
      ...(preview.secretWarnings.length
        ? [`Secret scan (indicative only): ${preview.secretWarnings.join(", ")}`]
        : []),
    ].join("\n");
    const choice = await vscode.window.showWarningMessage(
      `Send message ${preview.turnId} (≈${preview.estimatedTokens} tokens) to your web chat?`,
      { modal: true, detail },
      "Copy and send",
    );
    if (choice !== "Copy and send") {
      this.notice("Not sent. Nothing was built and nothing left this machine.", "warn");
      return;
    }
    const built = await engine.buildRequest();
    await vscode.env.clipboard.writeText(built.json);
    this.notice(
      [
        `Message ${built.turnId} is on your clipboard — paste it into your chat.`,
        ...built.warnings,
        ...(built.secretWarnings.length ? [`Secret scan: ${built.secretWarnings.join(", ")}`] : []),
      ].join(" "),
    );
  }

  /** Re-discloses a persisted open turn. Reads the artifact first; allocates nothing. */
  private async copyGate(engine: Engine, turnId: string): Promise<void> {
    const raw = await engine.store.readArtifact(engine.state.sessionId, `${turnId}_request.json`);
    const persisted = JSON.parse(raw) as {
      context: { label: string }[];
      constraints: { allowedPaths: string[] };
    };
    const choice = await vscode.window.showWarningMessage(
      `Disclose message ${turnId} again?`,
      {
        modal: true,
        detail: [
          "This is a re-disclosure: these bytes have already left once, and the chat you paste them into now may never have seen this material.",
          "",
          `Included (${persisted.context.length}): ${persisted.context.map((x) => x.label).join(", ")}`,
          `Patch authorization: ${persisted.constraints.allowedPaths.join(", ") || "none"}`,
          "Re-copying allocates no turn; the harness rechecks the recorded digest first.",
        ].join("\n"),
      },
      "Disclose and copy",
    );
    if (choice !== "Disclose and copy") return;
    const copied = await engine.copyRequest(turnId);
    await vscode.env.clipboard.writeText(copied.json);
    this.notice(
      `Message ${copied.turnId} is on your clipboard again.${copied.secretWarnings.length ? ` Secret scan: ${copied.secretWarnings.join(", ")}` : ""}`,
    );
  }

  /* ── replies ───────────────────────────────────────────────────────────────────────────── */

  private async accept(engine: Engine, raw: string): Promise<void> {
    try {
      // Byte-exact: no trim, no CRLF normalization, no re-serialization anywhere on this path.
      const result = await engine.receive(raw);
      this.send({ type: "accepted" });
      this.notice(
        [
          result.resolvedStale
            ? `Reply accepted for ${result.turnId} — it answered an older message than the last one you sent.`
            : `Reply accepted for ${result.turnId}.`,
          ...result.warnings,
        ].join(" "),
      );
    } catch {
      // The stored rejection is published with the next state; the webview renders it under
      // the reply box. When the model can act on it, the notice rides the clipboard at once.
      const stored = engine.state.lastRejection;
      if (stored && stored.envelope.stage !== "harness") {
        const copy = await engine.copyRejection().catch(() => undefined);
        if (copy) {
          await vscode.env.clipboard.writeText(copy.json);
          this.notice(
            "Rejected — the refusal notice is on your clipboard. Paste it into the same chat; the turn stays open and a corrected reply binds to it.",
            "danger",
          );
        }
      } else this.notice("Rejected. The details are below the reply box.", "danger");
    }
  }

  private async copyRejection(engine: Engine): Promise<void> {
    const copy = await engine.copyRejection();
    await vscode.env.clipboard.writeText(copy.json);
    this.notice(`Rejection notice copied (${copy.bytes} bytes). Paste it into the same chat.`);
  }

  /* ── patches and turns ─────────────────────────────────────────────────────────────────── */

  /**
   * Opens one real VS Code diff per affected file: current worktree content on the left, the
   * patched result on the right. The right side lives behind a read-only provider, so no tab
   * can become dirty, prompt to save, or write anything. Paths come from the harness's own
   * verified review; nothing here re-derives them from the diff text.
   */
  private async openPatchDiffs(engine: Engine): Promise<void> {
    const patch = engine.state.activePatch;
    const review = engine.state.patchReview;
    if (!patch || !review) throw new Error("There is no reviewed patch to preview");
    const files = await previewPatch(engine.root, patch, review.paths);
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
        // A created file has no worktree side; an empty preview document stands in for it.
        left = vscode.Uri.from({ scheme: PREVIEW_SCHEME, path: `/${token}/before/${file.path}` });
        this.previews.set(left.path, "");
      } else left = vscode.Uri.file(path.join(engine.root, ...file.path.split("/")));
      await vscode.commands.executeCommand(
        "vscode.diff",
        left,
        right,
        `${file.path} · Webilot patch`,
        { preview: files.length === 1, preserveFocus: index > 0 },
      );
    }
  }

  private async applyPatch(engine: Engine): Promise<void> {
    const patch = engine.state.activePatch;
    const review = engine.state.patchReview;
    if (!patch || !review) throw new Error("There is no reviewed patch to apply");
    await this.openPatchDiffs(engine);
    const stats = diffStats(patch);
    const choice = await vscode.window.showWarningMessage(
      `Apply the displayed patch (+${stats.additions} −${stats.deletions})?`,
      {
        modal: true,
        detail: `${review.paths.join("\n")}\n\nSuggested commands remain inert; applying changes only these files.`,
      },
      "Apply patch",
    );
    if (choice !== "Apply patch") return;
    await engine.apply();
    this.notice("Patch applied.");
  }

  private async openDiff(engine: Engine, turnId: string): Promise<void> {
    if (engine.state.activeRequest?.turnId !== turnId || !engine.state.patchReview)
      throw new Error(`No reviewed patch is held for turn ${turnId}`);
    await this.openPatchDiffs(engine);
  }

  private async discard(engine: Engine, turnId: string): Promise<void> {
    const choice = await vscode.window.showWarningMessage(
      `Discard open message ${turnId}?`,
      {
        modal: true,
        detail: "A reply to it will then be rejected. The turn id is never reused.",
      },
      "Discard",
    );
    if (choice === "Discard") await engine.discardTurn(turnId);
  }

  private async newChat(engine: Engine): Promise<void> {
    const choice = await vscode.window.showWarningMessage(
      "Start a new Webilot session?",
      {
        modal: true,
        detail:
          "The current session stays on disk and can be reopened from the terminal or the web console. Nothing is deleted.",
      },
      "New session",
    );
    if (choice === "New session") await engine.newSession();
  }

  /* ── state publication ─────────────────────────────────────────────────────────────────── */

  private async artifact(engine: Engine, turnId: string, name: string): Promise<string> {
    const key = `${engine.state.sessionId}/${turnId}/${name}`;
    const held = this.artifacts.get(key);
    if (held !== undefined) return held;
    const value = await engine.store.readArtifact(engine.state.sessionId, `${turnId}_${name}`);
    this.artifacts.set(key, value);
    return value;
  }

  private rejectionView(state: SessionState): RejectionView | null {
    const stored = state.lastRejection;
    if (!stored) return null;
    return {
      stage: stored.envelope.stage,
      ...(stored.turnId ? { turnId: stored.turnId } : {}),
      message: stored.envelope.errors[0]?.message ?? "The reply was refused.",
      errors: stored.envelope.errors.map((error) => ({
        code: error.code,
        message: error.message,
        suggestions: [...error.suggestions],
      })),
      offerCopy: stored.envelope.stage !== "harness",
    };
  }

  private async publish(engine?: Engine): Promise<void> {
    if (!this.sinks.size) return;
    const version = ++this.publishVersion;
    // Rendering must never throw: it runs inside `run`'s finally block, and opening
    // a session can fail legitimately (another window holds the lock, no repository).
    const active = engine ?? (await this.activeEngineSilently().catch(() => undefined));
    const state = active?.hasSession() ? active.state : undefined;
    const message: ChatState = {
      type: "state",
      version,
      busy: this.busy,
      connected: Boolean(state),
      reason: this.disconnectReason,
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
      transcript: [],
      rejection: null,
      flags: [],
      handoffArmed: false,
    };
    if (active && state) {
      try {
        message.session = {
          label: state.name ?? state.sessionId.slice(0, 8),
          epoch: state.chatEpoch,
          epochStart: state.epochStartTurn,
        };
        message.task = state.task;
        message.criteria = [...state.acceptanceCriteria];
        message.systemPrompt = state.systemPrompt ?? "";
        message.handoffArmed = state.handoff?.armed === true;
        message.chips = [
          ...state.selections.map((selection) => ({
            label: selectionLabel(selection),
            value: selectionLabel(selection),
            kind: "source" as const,
          })),
          ...state.selectedSkills.map((name) => ({
            label: name,
            value: name,
            kind: "skill" as const,
          })),
        ];
        message.templates = Object.keys(templates).map((id): TemplateView => ({
          id,
          text: templates[id as keyof typeof templates],
          selected: id === state.template,
        }));
        message.openTurns = state.openTurns.map((turn) => ({
          turnId: turn.turnId,
          attempts: turn.attempts,
          builtAt: turn.builtAt,
        }));
        message.flags = [
          ...(state.handoff?.armed ? ["handoff armed"] : []),
          ...(state.continuation ? [`continuation from ${state.continuation.turnId}`] : []),
          ...(state.template !== "implement" ? [`style: ${state.template}`] : []),
        ];
        message.rejection = this.rejectionView(state);
        // Newest turn first: the freshest asks are the ones the operator is being asked to
        // answer right now, so they sit on top of the composer popover.
        message.pendingAsks = [...state.askLedger]
          .filter((entry) => entry.status === "pending")
          .sort((a, b) => Number(b.turnId) - Number(a.turnId))
          .map((entry) => ({
            id: entry.id,
            kind: entry.kind,
            display: entry.display,
            reason: entry.reason,
            canGrant: entry.kind === "file",
            canSearch: entry.kind === "search",
            ...(entry.kind === "search" && entry.hits ? { hits: entry.hits } : {}),
          }));
        const inspected = await active.repository.inspect(active.root).catch(() => undefined);
        if (inspected)
          message.repo = {
            name: inspected.rootName,
            branch: inspected.branch,
            dirty: inspected.dirty,
            root: active.root,
          };
        const events = await active.store.readEvents(state.sessionId);
        const byText = new Map(Object.entries(templates).map(([id, text]) => [text, id] as const));
        message.transcript = await buildTranscript({
          events,
          state,
          read: (turnId, name) => this.artifact(active, turnId, name),
          templateIdOf: (text) => byText.get(text),
        });
        if (state.task.trim()) {
          const preview = await active.previewRequest().catch(() => undefined);
          if (preview)
            message.preview = {
              tokens: preview.estimatedTokens,
              omitted: preview.omitted.length,
            };
        }
      } catch {
        /* a partial snapshot still renders; the transcript simply shows what was read */
      }
    }
    if (version !== this.publishVersion) return;
    this.send(message);
  }
}
