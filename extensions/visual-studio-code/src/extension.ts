import { randomUUID } from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  normalizeRepositoryPath,
  parseSelection,
  selectionLabel,
  type Engine,
  type ReceiveResult,
} from "@webilot/core";
import { createWebilot } from "@webilot/infra";
import { findGitRoot } from "./repository.js";
import { selectionRange } from "./selection.js";

const VIEW_ID = "webilot.sidebar";

// Derived from the application service rather than declared against `@webilot/domain`, which is
// not a dependency of this extension and must not become one to type a rendering.
type SessionState = Engine["state"];
type ResponseAction = ReceiveResult["response"]["actions"][number];

const MESSAGES = [
  "ready",
  "submit",
  "action",
  "removeContext",
  "clearContext",
  "copyTurn",
  "discardTurn",
] as const;

interface WebviewMessage {
  readonly type: (typeof MESSAGES)[number];
  readonly value?: unknown;
}

function isWebviewMessage(value: unknown): value is WebviewMessage {
  if (!value || typeof value !== "object") return false;
  const message = value as Record<string, unknown>;
  return typeof message.type === "string" && (MESSAGES as readonly string[]).includes(message.type);
}

function age(at: string): string {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 60000));
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

interface ActionRow {
  label: string;
  text: string;
  untrusted: boolean;
}
interface ActionView {
  title: string;
  badges: string[];
  rows: ActionRow[];
}

/** Model-authored prose, labelled where it is constructed so no renderer has to remember. */
const chat = (label: string, text: string): ActionRow => ({
  label: `${label} · from web chat`,
  text,
  untrusted: true,
});
const local = (label: string, text: string): ActionRow => ({ label, text, untrusted: false });

function actionView(
  action: ResponseAction,
  index: number,
  turnId: string,
  state: SessionState,
): ActionView {
  switch (action.type) {
    case "patch": {
      const review = state.patchReview;
      return {
        title: "patch",
        badges: [
          review
            ? `verified locally · ${review.paths.length} file(s) · +${review.additions} -${review.deletions}`
            : "no local patch review is held",
        ],
        rows: [
          chat("summary", action.summary),
          ...(review ? [local("paths", review.paths.join("\n"))] : []),
          local("apply", "Use Review & apply; the full diff opens in an editor first."),
        ],
      };
    }
    case "request_context":
      return {
        title: "context asks",
        badges: [
          `${action.requests.length} ask(s)`,
          "grant or deny in the terminal or web console",
        ],
        rows: action.requests.flatMap((ask, askIndex) => {
          // `<turnId>.<actionIndex>.<askIndex>` is the harness's own identifier. A miss shows no
          // local resolution rather than re-parsing the model's own string into a path.
          const entry = state.askLedger.find((e) => e.id === `${turnId}.${index}.${askIndex}`);
          return [
            local(
              entry ? `${entry.kind} · ${entry.status}` : "ask",
              entry?.display ?? "(not resolved locally)",
            ),
            chat("reason", ask.reason),
          ];
        }),
      };
    case "request_command":
      return {
        title: "command ask",
        badges: ["inert · no execution authority here", `expects ${action.expect}`],
        rows: [
          chat("purpose", action.purpose),
          // One argument per row: a re-joined shell string is the artifact that lies about what runs.
          chat("argv", action.argv.map((value, i) => `${i}  ${value}`).join("\n")),
          local(
            "note",
            "Webilot does not sandbox. Nothing runs from this sidebar. Approve an exact argument vector, or attach output, in the terminal or the web console.",
          ),
        ],
      };
    case "compaction":
      return {
        title: "compaction",
        badges: ["covered turns verified against packed history"],
        rows: [
          local("covers turns", action.coveredTurns.join(", ")),
          ...state.compactions
            .filter((record) => record.sourceTurnId === turnId)
            .map((record) =>
              local("recorded", `${record.sha256.slice(0, 16)} through ${record.throughTurnId}`),
            ),
          chat("digest", action.digest),
        ],
      };
    case "suggest_command":
      return {
        title: "suggested command",
        badges: ["inert · never executed"],
        rows: [
          chat("command", action.command),
          chat("purpose", action.purpose),
          local("note", "Webilot never executes a suggested command, in any configuration."),
        ],
      };
    case "note":
      return { title: "note", badges: [], rows: [chat("note", action.text)] };
  }
}

async function selectWorkspaceFolder(): Promise<vscode.WorkspaceFolder | undefined> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders?.length) return undefined;
  const activeUri = vscode.window.activeTextEditor?.document.uri;
  const activeFolder = activeUri ? vscode.workspace.getWorkspaceFolder(activeUri) : undefined;
  if (activeFolder) return activeFolder;
  if (folders.length === 1) return folders[0];
  const picked = await vscode.window.showQuickPick(
    folders.map((folder) => ({ label: folder.name, description: folder.uri.fsPath, folder })),
    { placeHolder: "Select the workspace to use with Webilot" },
  );
  return picked?.folder;
}

class WebilotController implements vscode.Disposable {
  private readonly engines = new Map<string, Promise<Engine>>();
  private view: vscode.WebviewView | undefined;
  private busy = false;
  private publishVersion = 0;
  /** Last receive in this window. Ephemeral: the persisted response carries the turn id itself. */
  private binding: { turnId: string; stale: boolean; dropped: string[] } | undefined;

  dispose(): void {
    // Disposal is synchronous and the host may exit immediately afterwards, so the
    // lock is dropped synchronously rather than in a promise that may never run.
    for (const pending of this.engines.values())
      void pending.then(
        (engine) => engine.store.releaseSync(),
        () => undefined,
      );
    this.engines.clear();
  }

  async resolveWebviewView(view: vscode.WebviewView): Promise<void> {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((message: unknown) => void this.receiveMessage(message));
    await this.publish();
  }

  async open(): Promise<void> {
    const engine = await this.activeEngine();
    if (!engine) return;
    await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
    await this.publish(engine);
  }

  async addEditorSelection(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== "file") {
      await vscode.window.showWarningMessage("Open a local file before adding lines to Webilot.");
      return;
    }
    const root = await findGitRoot(path.dirname(editor.document.uri.fsPath));
    if (!root) {
      await vscode.window.showWarningMessage("The active file is not inside a Git repository.");
      return;
    }
    const relative = path.relative(root, editor.document.uri.fsPath).split(path.sep).join("/");
    if (!relative || relative === ".." || relative.startsWith("../")) {
      await vscode.window.showErrorMessage(
        "Only repository files can be added to Webilot context.",
      );
      return;
    }
    const { start, end } = selectionRange(editor.selection);
    const value = `${relative}:${start}${end === start ? "" : `-${end}`}`;
    await this.run(async () => {
      const engine = await this.engine(root);
      if (!engine.state.selections.some((item) => selectionLabel(item) === value))
        await engine.addSelection(parseSelection(value));
      await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
      await vscode.window.showInformationMessage(`Added ${value} to Webilot context.`);
      await this.publish(engine);
    });
  }

  private engine(root: string): Promise<Engine> {
    const existing = this.engines.get(root);
    if (existing) return existing;
    const created = createWebilot(root);
    this.engines.set(root, created);
    created.catch(() => this.engines.delete(root));
    return created;
  }

  private async activeEngine(): Promise<Engine | undefined> {
    const root = await this.activeRoot();
    return root ? this.engine(root) : undefined;
  }

  private async activeRoot(): Promise<string | undefined> {
    const folder = await selectWorkspaceFolder();
    if (!folder) {
      await vscode.window.showWarningMessage("Open a folder or workspace before starting Webilot.");
      return undefined;
    }
    if (folder.uri.scheme !== "file") {
      await vscode.window.showErrorMessage("Webilot requires a local filesystem workspace.");
      return undefined;
    }
    const root = await findGitRoot(folder.uri.fsPath);
    if (!root)
      await vscode.window.showWarningMessage(
        "Webilot needs the workspace to be inside a Git repository.",
      );
    return root;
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

  private async receiveMessage(value: unknown): Promise<void> {
    if (!isWebviewMessage(value)) return;
    if (value.type === "ready") return this.publish();
    await this.run(async () => {
      const engine = await this.activeEngine();
      if (!engine) return;
      if (value.type === "clearContext") await engine.clearSelections();
      else if (value.type === "removeContext" && typeof value.value === "string")
        await engine.removeSelection(value.value);
      else if (value.type === "copyTurn" && typeof value.value === "string")
        await this.offer(engine, await engine.copyRequest(value.value), []);
      else if (value.type === "discardTurn" && typeof value.value === "string")
        await this.discard(engine, value.value);
      else if (value.type === "submit" && typeof value.value === "string") {
        const task = value.value.trim();
        if (task) await engine.setTask(task);
      } else if (value.type === "action" && typeof value.value === "string")
        await this.action(engine, value.value);
      await this.publish(engine);
    });
  }

  /**
   * The one outbound disclosure gate, shared with the terminal and the web console through
   * `engine.disclosure()`, and derived from the bytes that will actually leave the machine.
   */
  private async offer(
    engine: Engine,
    copied: { json: string; turnId: string },
    warnings: string[],
  ): Promise<void> {
    const disclosure = engine.disclosure(copied.json);
    const detail = [
      `${disclosure.bytes} bytes to a shared clipboard and an untrusted web chat provider.`,
      ...(disclosure.redisclosure
        ? ["This re-discloses prior session material to a conversation that has not seen it."]
        : []),
      `Included: ${disclosure.includedPaths.join(", ") || "none"}`,
      ...warnings,
      ...(disclosure.secretWarnings.length
        ? [`Secret scan warnings (not exhaustive): ${disclosure.secretWarnings.join(", ")}`]
        : []),
    ].join("\n");
    const choice = await vscode.window.showWarningMessage(
      `Copy the persisted request for turn ${copied.turnId}?`,
      { modal: true, detail },
      "Copy request",
    );
    if (choice === "Copy request") await vscode.env.clipboard.writeText(copied.json);
    else
      await vscode.window.showInformationMessage(
        `Not copied. Turn ${copied.turnId} stays open and can be copied again.`,
      );
  }

  private async discard(engine: Engine, turnId: string): Promise<void> {
    const choice = await vscode.window.showWarningMessage(
      `Discard open turn ${turnId}?`,
      {
        modal: true,
        detail: "A reply to this turn will then be rejected. The turn id is never reused.",
      },
      "Discard turn",
    );
    if (choice === "Discard turn") await engine.discardTurn(turnId);
  }

  private async action(engine: Engine, action: string): Promise<void> {
    if (action === "send") {
      const built = await engine.buildRequest();
      await this.offer(engine, built, built.warnings);
      return;
    }
    // Re-offers an already built request: reads persisted bytes and allocates no turn.
    if (action === "copy") {
      await this.offer(engine, await engine.copyRequest(), []);
      return;
    }
    if (action === "receive") {
      const result = await engine.receive(await vscode.env.clipboard.readText());
      // A turn built before the current context authorized paths that context no longer holds.
      const dropped = result.resolvedStale
        ? (engine.state.activeRequest?.constraints.allowedPaths ?? []).filter(
            (p) => !engine.state.selections.some((s) => normalizeRepositoryPath(s.path) === p),
          )
        : [];
      this.binding = { turnId: result.turnId, stale: result.resolvedStale, dropped };
      await vscode.window.showInformationMessage(
        `Bound turn ${result.turnId}${result.resolvedStale ? " — stale resolution: a newer turn is still open" : ""}. Accepted ${result.response.status}.${result.warnings.length ? ` ${result.warnings.join(" ")}` : ""}`,
      );
      return;
    }
    if (action === "check") {
      await engine.check();
      await vscode.window.showInformationMessage("Patch check passed and fingerprints refreshed.");
      return;
    }
    if (action === "apply") {
      const patch = engine.state.activePatch;
      const review = engine.state.patchReview;
      if (!patch || !review) throw new Error("There is no reviewed patch to apply");
      const document = await vscode.workspace.openTextDocument({
        content: patch,
        language: "diff",
      });
      await vscode.window.showTextDocument(document, { preview: true, preserveFocus: false });
      const choice = await vscode.window.showWarningMessage(
        `Apply the displayed patch to ${review.paths.join(", ")}? Suggested commands remain inert.`,
        { modal: true },
        "Apply patch",
      );
      if (choice === "Apply patch") {
        await engine.apply();
        await vscode.window.showInformationMessage("Webilot patch applied.");
      }
      return;
    }
    if (action === "new") {
      await engine.newSession();
      this.binding = undefined;
    }
  }

  private async publish(engine?: Engine): Promise<void> {
    if (!this.view) return;
    const version = ++this.publishVersion;
    // Rendering must never throw: it runs inside `run`'s finally block, and opening
    // a session can fail legitimately (another window holds the lock, no repository).
    const active = engine ?? (await this.activeEngineSilently().catch(() => undefined));
    const state = active?.state;
    const response = state?.activeResponse;
    await this.view.webview.postMessage({
      type: "state",
      version,
      busy: this.busy,
      connected: Boolean(active),
      task: state?.task ?? "",
      session: state
        ? `${state.name ?? state.sessionId.slice(0, 8)} · chat #${state.chatEpoch} since ${state.epochStartTurn}`
        : "No repository",
      flags: [
        ...(state?.handoff?.armed ? ["handoff armed"] : []),
        ...(state?.continuation ? [`continuation from ${state.continuation.turnId}`] : []),
      ],
      turns: (state?.openTurns ?? []).map((turn) => ({
        id: turn.turnId,
        label: `${turn.turnId} · ${age(turn.builtAt)} old · ${turn.attempts} attempt(s) · ${turn.destination ?? "no destination"}`,
      })),
      response: response
        ? { turnId: response.turnId, status: response.status, summary: response.summary }
        : null,
      binding: this.binding ?? null,
      actions:
        response && state
          ? response.actions.map((a, i) => actionView(a, i, response.turnId, state))
          : [],
      hasPatch: Boolean(state?.activePatch),
      context: state?.selections.map(selectionLabel) ?? [],
    });
  }

  private async activeEngineSilently(): Promise<Engine | undefined> {
    const uri = vscode.window.activeTextEditor?.document.uri;
    const folder = uri
      ? vscode.workspace.getWorkspaceFolder(uri)
      : vscode.workspace.workspaceFolders?.[0];
    if (folder?.uri.scheme !== "file") return undefined;
    const root = await findGitRoot(folder.uri.fsPath);
    return root ? this.engine(root) : undefined;
  }

  private html(webview: vscode.Webview): string {
    const nonce = randomUUID().replaceAll("-", "");
    return `<!doctype html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>body{padding:12px;color:var(--vscode-foreground);font-family:var(--vscode-font-family)}.brand{display:flex;align-items:center;gap:8px;margin-bottom:10px}.mark{font-size:22px}.brand strong{font-size:14px}.muted{color:var(--vscode-descriptionForeground);font-size:12px}textarea{box-sizing:border-box;width:100%;min-height:96px;resize:vertical;padding:9px;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,transparent);font:inherit}textarea:focus{outline:1px solid var(--vscode-focusBorder)}button{border:0;padding:7px 10px;color:var(--vscode-button-foreground);background:var(--vscode-button-background);cursor:pointer}button:disabled{opacity:.5;cursor:default}.submit{width:100%;margin-top:7px}.actions{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin:14px 0}.actions button{color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground)}.heading{display:flex;justify-content:space-between;align-items:center;margin:16px 0 7px}.heading span{font-size:11px;font-weight:600;text-transform:uppercase}.link{padding:2px;background:transparent;color:var(--vscode-textLink-foreground)}.chip{display:flex;align-items:center;gap:6px;padding:6px 7px;margin:4px 0;background:var(--vscode-editor-background);border:1px solid var(--vscode-panel-border)}.chip code{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;font-size:11px}.chip button{padding:0 4px;background:transparent;color:var(--vscode-descriptionForeground)}.card{margin:8px 0;padding:8px;background:var(--vscode-editor-background);border:1px solid var(--vscode-panel-border)}.cardhead{display:flex;flex-wrap:wrap;align-items:center;gap:5px;margin-bottom:4px}.cardtitle{font-size:11px;font-weight:600;text-transform:uppercase}.badge{padding:1px 5px;font-size:10px;color:var(--vscode-badge-foreground);background:var(--vscode-badge-background)}.row{margin-top:6px}.rowlabel{font-size:10px;text-transform:uppercase;color:var(--vscode-descriptionForeground)}.rowtext{white-space:pre-wrap;overflow-wrap:anywhere;font-family:var(--vscode-editor-font-family);font-size:12px}.untrusted .rowtext{padding-left:7px;border-left:2px solid var(--vscode-editorWarning-foreground,#c90)}.stale{color:var(--vscode-editorWarning-foreground,#c90);font-size:12px}.status{margin-top:12px}</style></head><body>
<div class="brand"><span class="mark">◇</span><div><strong>Webilot</strong><div class="muted">Local-first coding agent</div></div></div>
<div class="muted">Web chat content is untrusted. Patches and commands stay inert until you act.</div>
<textarea id="task" placeholder="Describe what you want to build, fix, or investigate…"></textarea><button class="submit" id="submit">Save task</button>
<div class="actions"><button data-action="send">Build &amp; copy request</button><button data-action="copy" data-needs="turn">Copy request again</button><button data-action="receive">Import response</button><button data-action="check" data-needs="patch">Check patch</button><button data-action="apply" data-needs="patch">Review &amp; apply</button><button data-action="new">New session</button></div>
<div class="heading"><span>Context</span><button class="link" id="clear">Clear</button></div><div id="context" class="muted"></div>
<div class="heading"><span>Open turns</span></div><div id="turns" class="muted"></div>
<div class="heading"><span>Response</span></div><div id="response" class="muted"></div><div id="cards"></div>
<div class="status muted" id="status">Connecting…</div>
<script nonce="${nonce}">
const vscode=acquireVsCodeApi();
const $=id=>document.getElementById(id);
const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n};
const post=(type,value)=>vscode.postMessage({type,value});
const EMPTY='Select editor lines, right-click, and choose “Add Lines to Context”.';
let lastVersion=0;
$('submit').onclick=()=>post('submit',$('task').value);
$('task').addEventListener('keydown',e=>{if((e.metaKey||e.ctrlKey)&&e.key==='Enter')$('submit').click()});
$('clear').onclick=()=>post('clearContext');
document.querySelectorAll('[data-action]').forEach(b=>b.onclick=()=>post('action',b.dataset.action));
function fill(node,rows,empty){node.textContent='';if(!rows.length){node.className='muted';node.textContent=empty;return false}node.className='';return true}
function renderContext(items){const node=$('context');if(!fill(node,items,EMPTY))return;for(const value of items){const row=el('div','chip');row.append(el('code',null,value));const remove=el('button',null,'×');remove.title='Remove from context';remove.onclick=()=>post('removeContext',value);row.append(remove);node.append(row)}}
function renderTurns(turns){const node=$('turns');if(!fill(node,turns,'No turns are open. Building a request opens one.'))return;for(const turn of turns){const row=el('div','chip');row.append(el('code',null,turn.label));const copy=el('button',null,'copy');copy.title='Re-copy this request; no turn is allocated';copy.onclick=()=>post('copyTurn',turn.id);const drop=el('button',null,'×');drop.title='Discard this turn; a reply to it will be rejected';drop.onclick=()=>post('discardTurn',turn.id);row.append(copy,drop);node.append(row)}}
function renderResponse(response,binding){const node=$('response');node.textContent='';if(!response){node.className='muted';node.textContent='No response has been accepted.';return}node.className='';const head=el('div','cardhead');head.append(el('span','cardtitle','turn '+response.turnId),el('span','badge',response.status));if(binding&&binding.turnId===response.turnId&&binding.stale)head.append(el('span','badge','stale resolution'));node.append(head);const summary=el('div','row untrusted');summary.append(el('div','rowlabel','summary · from web chat'),el('div','rowtext',response.summary));node.append(summary);if(binding&&binding.turnId===response.turnId&&binding.stale)node.append(el('div','stale','A newer turn was open when this bound.'+(binding.dropped.length?' It authorized '+binding.dropped.join(', ')+', no longer in your context.':'')))}
function renderCards(actions){const node=$('cards');node.textContent='';for(const action of actions){const card=el('div','card');const head=el('div','cardhead');head.append(el('span','cardtitle',action.title));for(const badge of action.badges)head.append(el('span','badge',badge));card.append(head);for(const row of action.rows){const block=el('div',row.untrusted?'row untrusted':'row');block.append(el('div','rowlabel',row.label),el('div','rowtext',row.text));card.append(block)}node.append(card)}}
window.addEventListener('message',event=>{const s=event.data;if(s.type!=='state'||s.version<=lastVersion)return;lastVersion=s.version;
$('task').value=s.task;
$('status').textContent=s.busy?'Working…':s.connected?[s.session,...s.flags].join(' · '):'Open a Git repository';
renderContext(s.context);renderTurns(s.turns);renderResponse(s.response,s.binding);renderCards(s.actions);
for(const b of document.querySelectorAll('button'))b.disabled=s.busy||!s.connected||(b.dataset.needs==='patch'&&!s.hasPatch)||(b.dataset.needs==='turn'&&!s.turns.length)});
post('ready');
</script></body></html>`;
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const controller = new WebilotController();
  context.subscriptions.push(
    controller,
    vscode.window.registerWebviewViewProvider(VIEW_ID, controller),
    vscode.commands.registerCommand("webilot.open", () => controller.open()),
    vscode.commands.registerCommand("webilot.addLinesToContext", () =>
      controller.addEditorSelection(),
    ),
  );
}

export function deactivate(): void {}
