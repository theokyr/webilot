// Bundles the one chat UI that both the browser console and the VS Code webview load.
// Workspace packages resolve to their TypeScript sources through the `source` condition, so
// this needs no prior monorepo build.
import { build, context } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";

const root = new URL("../packages/ui/", import.meta.url);
const out = new URL("dist/", root);
await mkdir(out, { recursive: true });
const options = {
  entryPoints: [new URL("src/main.ts", root).pathname],
  bundle: true,
  format: "esm",
  target: "es2022",
  conditions: ["source"],
  sourcemap: true,
  outfile: new URL("ui.js", out).pathname,
  logLevel: "warning",
};
await copyFile(new URL("src/ui.css", root), new URL("ui.css", out));
await copyFile(new URL("index.html", root), new URL("index.html", out));
if (process.argv.includes("--watch")) await (await context(options)).watch();
else await build(options);
