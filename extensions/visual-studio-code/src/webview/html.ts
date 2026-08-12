/**
 * The webview shell: CSP, stylesheet, and the mount point. All rendering happens in the bundled
 * webview script; nothing else is allowed to execute, and no remote origin is reachable.
 */
export function shell(cspSource: string, scriptUri: string, nonce: string): string {
  return `<!doctype html><html><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${cspSource};">
<style>
:root{
  --fg:var(--vscode-foreground);
  --muted:var(--vscode-descriptionForeground);
  --bg:var(--vscode-sideBar-background,var(--vscode-editor-background));
  --card:var(--vscode-editor-background);
  --border:var(--vscode-panel-border,rgba(128,128,128,.25));
  --accent:var(--vscode-focusBorder);
  --warn:var(--vscode-editorWarning-foreground,#c90);
  --danger:var(--vscode-errorForeground,#d33);
  --ok:var(--vscode-testing-iconPassed,#3a3);
}
*{box-sizing:border-box}
html,body{height:100%}
body{margin:0;display:flex;flex-direction:column;color:var(--fg);background:var(--bg);font-family:var(--vscode-font-family);font-size:13px}
button{border:0;font:inherit;cursor:pointer;color:inherit;background:none;padding:0}
button:disabled{opacity:.45;cursor:default}
textarea{font:inherit;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border,transparent);border-radius:6px;padding:8px;resize:none;width:100%}
textarea:focus{outline:1px solid var(--accent)}
.mono{font-family:var(--vscode-editor-font-family);font-size:12px}
.muted{color:var(--muted)}
.trunc{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}

/* ── frame ── */
.head{display:flex;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid var(--border);flex:none}
.head .mark{font-size:16px}
.head .title{font-weight:600}
.head .sub{font-size:11px}
.head .spacer{flex:1}
.iconbtn{padding:2px 6px;border-radius:4px;color:var(--muted)}
.iconbtn:hover{background:var(--vscode-toolbar-hoverBackground,rgba(128,128,128,.15));color:var(--fg)}
.headbtn{text-align:left;padding:2px 6px;margin:-2px -6px;border-radius:4px;min-width:0}
.headbtn:hover{background:var(--vscode-toolbar-hoverBackground,rgba(128,128,128,.15))}
.flags{display:flex;flex-wrap:wrap;gap:4px;padding:4px 10px 0}
.transcript{flex:1;overflow-y:auto;padding:10px;display:flex;flex-direction:column;gap:10px}
.composer{flex:none;border-top:1px solid var(--border);padding:8px 10px;display:flex;flex-direction:column;gap:6px}

/* ── bubbles ── */
.turn{display:flex;flex-direction:column;gap:2px}
.bubble{border:1px solid var(--border);border-radius:10px;padding:8px 10px;background:var(--card)}
.turn-operator .bubble{border-top-right-radius:2px;margin-left:14%;background:var(--vscode-list-hoverBackground,var(--card))}
.turn-model .bubble{border-top-left-radius:2px;margin-right:6%}
.bubblehead{display:flex;flex-wrap:wrap;align-items:center;gap:5px;margin-bottom:4px}
.who{font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.4px;color:var(--muted)}
.turnid{font-size:10px;color:var(--muted);font-family:var(--vscode-editor-font-family)}
.time{font-size:10px;color:var(--muted);margin-left:auto}
.tasktext{white-space:pre-wrap;overflow-wrap:anywhere}
.criteria{margin:6px 0 0;padding-left:16px}
.criteria li{margin:1px 0}

/* ── pills, badges, chips ── */
.pill{font-size:10px;padding:1px 7px;border-radius:999px;border:1px solid var(--border);color:var(--muted);white-space:nowrap}
.pillbtn{max-width:40%}
.pillbtn:hover{color:var(--fg);border-color:var(--accent)}
.pill-ok{color:var(--ok);border-color:var(--ok)}
.pill-warn{color:var(--warn);border-color:var(--warn)}
.pill-danger{color:var(--danger);border-color:var(--danger)}
.pill-info{color:var(--accent);border-color:var(--accent)}
.badge{font-size:10px;padding:1px 5px;border-radius:3px;color:var(--vscode-badge-foreground);background:var(--vscode-badge-background)}
.badge-untrusted{background:transparent;color:var(--warn);border:1px solid var(--warn)}
.chips{display:flex;flex-wrap:wrap;gap:4px}
.chip{display:inline-flex;align-items:center;gap:5px;max-width:100%;font-size:11px;padding:2px 7px;border-radius:999px;border:1px solid var(--border);background:var(--card)}
.chip-source{border-color:var(--accent)}
.chip-skill{border-style:dashed}
.chip-omitted{opacity:.55;text-decoration:line-through}
.chip .x{color:var(--muted);padding:0 1px}
.chip .x:hover{color:var(--danger)}
.chip .n{color:var(--muted);font-size:10px}
.chip-clear{color:var(--muted)}
.chip-clear:hover{color:var(--danger);border-color:var(--danger)}

/* ── cards inside a model bubble ── */
.card{border:1px solid var(--border);border-radius:6px;margin-top:6px;background:var(--bg)}
.card-danger{border-color:var(--warn)}
.cardhead{display:flex;flex-wrap:wrap;align-items:center;gap:5px;padding:5px 8px;border-bottom:1px solid var(--border)}
.cardtitle{font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.4px}
.cardbody{padding:6px 8px;display:flex;flex-direction:column;gap:6px}
.row .rowlabel{font-size:10px;text-transform:uppercase;color:var(--muted);margin-bottom:1px}
.row .rowtext{white-space:pre-wrap;overflow-wrap:anywhere;font-family:var(--vscode-editor-font-family);font-size:12px}
.row-untrusted .rowtext{border-left:2px solid var(--warn);padding-left:7px}
.buttons{display:flex;flex-wrap:wrap;gap:6px}
.btn{font-size:12px;padding:3px 10px;border-radius:4px;color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground)}
.btn:hover{background:var(--vscode-button-secondaryHoverBackground,var(--vscode-button-secondaryBackground))}
.btn-primary{color:var(--vscode-button-foreground);background:var(--vscode-button-background)}
.btn-primary:hover{background:var(--vscode-button-hoverBackground,var(--vscode-button-background))}
.btn-ghost{background:transparent;color:var(--muted)}
.btn-ghost:hover{color:var(--fg);background:var(--vscode-toolbar-hoverBackground,rgba(128,128,128,.15))}
.btn-sm{font-size:11px;padding:1px 8px}

/* ── markdown prose (model-authored, DOM-built, never innerHTML) ── */
.md{font-family:var(--vscode-font-family)}
.md .md-p{margin:0 0 6px}
.md .md-p:last-child{margin-bottom:0}
.md code{font-family:var(--vscode-editor-font-family);font-size:11px;background:var(--vscode-textCodeBlock-background,rgba(128,128,128,.15));border-radius:3px;padding:0 3px}
.md .md-pre{margin:4px 0;padding:6px 8px;overflow-x:auto;background:var(--vscode-textCodeBlock-background,rgba(128,128,128,.12));border:1px solid var(--border);border-radius:5px}
.md .md-pre code{background:none;padding:0;white-space:pre;font-size:11px}
.md .md-h{font-weight:700;margin:6px 0 3px}
.md .md-h1,.md .md-h2{font-size:13px}
.md .md-h3,.md .md-h4,.md .md-h5,.md .md-h6{font-size:12px}
.md .md-list{margin:2px 0 6px;padding-left:18px}
.md .md-list li{margin:1px 0}
.md .md-quote{margin:4px 0;padding:2px 8px;border-left:3px solid var(--border);color:var(--muted)}
.md hr{border:0;border-top:1px solid var(--border);margin:6px 0}
.md .md-link{text-decoration:underline}
.md .md-url{color:var(--muted);overflow-wrap:anywhere}

/* ── pending-ask popover above the composer ── */
.askbar-wrap{border-top:1px solid var(--border)}
.askbar{border:1px solid var(--accent);border-radius:8px;padding:6px 8px;display:flex;flex-direction:column;gap:5px;background:var(--card)}
.askbar-head{display:flex;align-items:center;gap:6px}
.askbar-head .spacer{flex:1}
.askbar-title{font-size:11px;font-weight:700}
.askbar-list{display:flex;flex-direction:column;gap:3px;max-height:180px;overflow-y:auto}
.askbar-item{display:flex;align-items:center;gap:6px}
.askbar-display{flex:1;font-family:var(--vscode-editor-font-family);font-size:11px}
.askbar-hits{display:flex;flex-direction:column;gap:2px;margin:0 0 3px 14px}

/* ── diff ── */
.diff{max-height:240px;overflow:auto;border-top:1px solid var(--border);font-family:var(--vscode-editor-font-family);font-size:11px;line-height:1.5;white-space:pre;padding:4px 0}
.diff div{padding:0 8px}
.d-add{color:var(--vscode-gitDecoration-addedResourceForeground,var(--ok));background:rgba(0,160,0,.08)}
.d-del{color:var(--vscode-gitDecoration-deletedResourceForeground,var(--danger));background:rgba(200,0,0,.08)}
.d-hunk{color:var(--accent)}
.d-meta{color:var(--muted)}

/* ── asks ── */
.ask{border:1px solid var(--border);border-radius:5px;padding:5px 7px;display:flex;flex-direction:column;gap:3px}
.ask.is-refused{opacity:.7}
.askhead{display:flex;flex-wrap:wrap;align-items:center;gap:5px}
.askdisplay{font-family:var(--vscode-editor-font-family);font-size:11px;overflow-wrap:anywhere}
.hits{display:flex;flex-direction:column;gap:2px}
.hit{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px;text-align:left;border:1px solid var(--border);border-radius:4px;padding:2px 6px}
.hit:hover{border-color:var(--accent)}
.hit-at{font-family:var(--vscode-editor-font-family);font-size:11px}
.hit-excerpt{color:var(--muted);font-size:11px;overflow-wrap:anywhere}

/* ── banners ── */
.banner{border:1px solid var(--border);border-left-width:3px;border-radius:5px;padding:6px 9px;display:flex;flex-direction:column;gap:4px}
.banner-title{font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.4px}
.banner-body{white-space:pre-wrap;overflow-wrap:anywhere}
.banner-ok{border-left-color:var(--ok)}.banner-ok .banner-title{color:var(--ok)}
.banner-warn{border-left-color:var(--warn)}.banner-warn .banner-title{color:var(--warn)}
.banner-danger{border-left-color:var(--danger)}.banner-danger .banner-title{color:var(--danger)}
.stages{display:flex;flex-wrap:wrap;gap:3px}
.hint{font-size:11px;color:var(--muted)}

/* ── composer ── */
.composer-chips{display:flex;flex-wrap:wrap;gap:4px;align-items:center}
.composer-box{display:flex;align-items:flex-end;gap:6px;border:1px solid var(--vscode-input-border,var(--border));border-radius:8px;background:var(--vscode-input-background);padding:4px}
.composer-box:focus-within{outline:1px solid var(--accent)}
.composer-box textarea{border:0;background:transparent;padding:5px 2px;max-height:200px;min-height:24px}
.composer-box textarea:focus{outline:none}
.plus,.sendbtn{flex:none;width:26px;height:26px;border-radius:6px;display:flex;align-items:center;justify-content:center;font-size:15px}
.plus{color:var(--muted)}
.plus:hover{background:var(--vscode-toolbar-hoverBackground,rgba(128,128,128,.15));color:var(--fg)}
.sendbtn{color:var(--vscode-button-foreground);background:var(--vscode-button-background)}
.menuwrap{position:relative}
.menu{position:absolute;bottom:32px;left:0;z-index:10;min-width:230px;background:var(--vscode-menu-background,var(--card));color:var(--vscode-menu-foreground,var(--fg));border:1px solid var(--border);border-radius:6px;box-shadow:0 4px 14px rgba(0,0,0,.3);padding:4px;display:flex;flex-direction:column}
.menu-item{display:flex;flex-direction:column;align-items:flex-start;gap:1px;text-align:left;padding:5px 8px;border-radius:4px}
.menu-item:hover{background:var(--vscode-menu-selectionBackground,rgba(128,128,128,.2))}
.menu-item .d{font-size:10px;color:var(--muted)}
.menu-sep{height:1px;background:var(--border);margin:3px 4px}
.composer-actions{display:flex;align-items:center;gap:6px}
.composer-actions .spacer{flex:1}
.idle{padding:22px 10px;text-align:center;color:var(--muted)}
.empty{padding:26px 12px;text-align:center;color:var(--muted);display:flex;flex-direction:column;gap:4px}
.empty .t{font-weight:600;color:var(--fg)}

/* ── modal ── */
.overlay{position:fixed;inset:0;z-index:20;background:rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center;padding:14px}
.modal{background:var(--card);border:1px solid var(--border);border-radius:8px;max-width:420px;width:100%;max-height:85vh;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:8px}
.modal h2{margin:0;font-size:13px}
.right{display:flex;justify-content:flex-end;gap:6px}
</style></head><body>
<div id="app"></div>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body></html>`;
}
