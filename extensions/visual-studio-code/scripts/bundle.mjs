// Three outputs, all from TypeScript sources through the `source` export condition:
// - out/extension.cjs: the extension host side (VS Code loads CommonJS);
// - out/host.cjs: the shared Webilot host, run by VS Code's own runtime when none is running;
// - out/ui/: the chat bundle the webview and the browser console both load.
import { build } from "esbuild";
import { cp, mkdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";

const here = new URL("..", import.meta.url);
const repo = new URL("../../", here);
const common = {
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  conditions: ["source"],
  logLevel: "warning",
};
await build({
  ...common,
  entryPoints: [new URL("src/extension.ts", here).pathname],
  external: ["vscode"],
  outfile: new URL("out/extension.cjs", here).pathname,
});
await build({
  ...common,
  entryPoints: [new URL("packages/host/src/bin.ts", repo).pathname],
  outfile: new URL("out/host.cjs", here).pathname,
  define: { "import.meta.url": "undefined" },
});
const ui = spawnSync(process.execPath, [new URL("scripts/build-ui.mjs", repo).pathname], {
  stdio: "inherit",
});
if (ui.status) process.exit(ui.status);
await mkdir(new URL("out/ui/", here), { recursive: true });
await cp(new URL("packages/ui/dist/", repo), new URL("out/ui/", here), { recursive: true });
