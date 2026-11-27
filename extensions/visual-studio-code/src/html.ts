/**
 * The webview shell: CSP, the shared stylesheet, and the shared chat bundle — the same files the
 * browser console loads. Nothing else may execute, and no remote origin is reachable; the bundle
 * talks only to this extension host through postMessage.
 */
export function shell(
  cspSource: string,
  scriptUri: string,
  styleUri: string,
  nonce: string,
): string {
  return `<!doctype html><html><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource}; script-src 'nonce-${nonce}'; font-src ${cspSource};">
<link rel="stylesheet" href="${styleUri}">
</head><body><script type="module" nonce="${nonce}" src="${scriptUri}"></script></body></html>`;
}
