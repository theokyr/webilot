/**
 * Installs the packaged extension.
 *
 *   node scripts/vsc-install.mjs             # first editor found on PATH: codium, then code
 *   node scripts/vsc-install.mjs code        # exactly this editor
 *   node scripts/vsc-install.mjs codium code-insiders   # every named editor
 *
 * Via npm, arguments pass through: `npm run vsc:install -- code`. Naming an editor makes its
 * absence an error; the no-argument form only requires that some editor exists.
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

const found = (editor) => !spawnSync(editor, ["--version"], { stdio: "ignore" }).error;
const install = (editor) => {
  console.log(`Installing into ${editor}…`);
  const result = spawnSync(editor, ["--install-extension", vsix, "--force"], {
    stdio: "inherit",
  });
  return result.status === 0;
};

const named = process.argv.slice(2);
const targets = named.length ? named : [["codium", "code"].find(found)].filter(Boolean);
if (!targets.length) {
  console.error(`Neither codium nor code is on PATH. Install manually: ${vsix}`);
  process.exit(1);
}
let failed = false;
for (const editor of targets) {
  if (!found(editor)) {
    console.error(`Editor not on PATH: ${editor}`);
    failed = true;
    continue;
  }
  if (!install(editor)) failed = true;
}
if (!failed) console.log("Installed. Reload any open editor window to pick up the new build.");
process.exit(failed ? 1 : 0);
