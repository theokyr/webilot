// Three outputs, all from TypeScript sources through the `source` export condition:
// - out/extension.cjs: the extension host side (VS Code loads CommonJS);
// - out/host.cjs: the shared Webilot host, run by VS Code's own runtime when none is running;
// - out/ui/: the chat bundle the webview and the browser console both load.
import { fileURLToPath } from "node:url";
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
  entryPoints: [fileURLToPath(new URL("src/extension.ts", here))],
  external: ["vscode"],
  outfile: fileURLToPath(new URL("out/extension.cjs", here)),
});
await build({
  ...common,
  entryPoints: [fileURLToPath(new URL("packages/host/src/bin.ts", repo))],
  outfile: fileURLToPath(new URL("out/host.cjs", here)),
  define: { "import.meta.url": "undefined" },
});
const ui = spawnSync(process.execPath, [fileURLToPath(new URL("scripts/build-ui.mjs", repo))], {
  stdio: "inherit",
});
if (ui.status) process.exit(ui.status);
await mkdir(new URL("out/ui/", here), { recursive: true });
await cp(new URL("packages/ui/dist/", repo), new URL("out/ui/", here), { recursive: true });
