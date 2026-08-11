/**
 * Installs the packaged extension.
 *
 *   node scripts/vsc-install.mjs             # first editor found on PATH: codium, then code
 *   node scripts/vsc-install.mjs code        # exactly this editor, from PATH
 *   node scripts/vsc-install.mjs codium code-insiders     # every named editor
 *   node scripts/vsc-install.mjs /opt/vscode-insiders/bin/code-insiders   # a concrete binary
 *   node scripts/vsc-install.mjs "C:\\tools\\VSCode-insiders\\bin\\code-insiders.cmd"
 *
 * Via npm, arguments pass through: `npm run vsc:install -- code`. Anything containing a path
 * separator is taken as a concrete CLI binary — an extracted (not installed) build works by
 * pointing at its `bin/` shim. Naming an editor or a path makes its absence an error; the
 * no-argument form only requires that some editor exists.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const vsix = fileURLToPath(
  new URL("../extensions/visual-studio-code/webilot-vscode.vsix", import.meta.url),
);
if (!existsSync(vsix)) {
  console.error(`No VSIX at ${vsix} — run \`npm run vsc:package\` first.`);
  process.exit(1);
}

const isPath = (editor) => editor.includes("/") || editor.includes("\\");
// Windows .cmd/.bat shims (the CLI entry of an extracted zip) are not directly executable by
// spawnSync; cmd.exe runs them, with the caret-quoting a plain shell:true would get wrong.
const command = (editor, args) =>
  /\.(cmd|bat)$/i.test(editor) ? ["cmd.exe", ["/d", "/s", "/c", editor, ...args]] : [editor, args];
const run = (editor, args, stdio) => {
  const [file, argv] = command(editor, args);
  return spawnSync(file, argv, { stdio });
};

const exists = (editor) =>
  isPath(editor)
    ? existsSync(editor)
    : !run(editor, ["--version"], "ignore").error &&
      run(editor, ["--version"], "ignore").status === 0;
const install = (editor) => {
  console.log(`Installing into ${editor}…`);
  return run(editor, ["--install-extension", vsix, "--force"], "inherit").status === 0;
};

const named = process.argv.slice(2);
const targets = named.length ? named : [["codium", "code"].find(exists)].filter(Boolean);
if (!targets.length) {
  console.error(`Neither codium nor code is on PATH. Install manually: ${vsix}`);
  process.exit(1);
}
let failed = false;
for (const editor of targets) {
  if (!exists(editor)) {
    console.error(isPath(editor) ? `No such file: ${editor}` : `Editor not on PATH: ${editor}`);
    failed = true;
    continue;
  }
  if (!install(editor)) failed = true;
}
if (!failed) console.log("Installed. Reload any open editor window to pick up the new build.");
process.exit(failed ? 1 : 0);
