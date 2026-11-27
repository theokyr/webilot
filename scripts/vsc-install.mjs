/**
 * Installs the packaged extension.
 *
 *   node scripts/vsc-install.mjs             # first editor found: codium, code, code-insiders
 *                                            # on PATH, then their usual Windows install folders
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
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const vsix = fileURLToPath(
  new URL("../extensions/visual-studio-code/webilot-vscode.vsix", import.meta.url),
);
if (!existsSync(vsix)) {
  console.error(`No VSIX at ${vsix} — run \`npm run vsc:package\` first.`);
  process.exit(1);
}

const isPath = (editor) => editor.includes("/") || editor.includes("\\");
const windows = process.platform === "win32";

/**
 * npm on Windows hands script arguments through cmd.exe, which escapes spaces and quotes with
 * carets (`^C:\Program^ Files\…^`) that then arrive here literally. A path that does not exist
 * as given is tried again with that escaping and any surrounding quotes removed.
 */
function unescape(argument) {
  if (existsSync(argument)) return argument;
  const plain = argument
    .replace(/\^(.)/g, "$1")
    .replace(/\^$/, "")
    .replace(/^"(.*)"$/, "$1");
  return plain;
}

// Windows .cmd/.bat shims (every VS Code CLI on Windows) run through cmd.exe. Its /s /c strips
// exactly one outer pair of quotes from the rest of the line, so the whole line is wrapped once
// more and every part quoted inside it; passed verbatim, a path with spaces survives intact.
const run = (editor, args, stdio) => {
  if (windows && /\.(cmd|bat)$/i.test(editor)) {
    const line = [editor, ...args].map((part) => `"${part}"`).join(" ");
    return spawnSync("cmd.exe", ["/d", "/s", "/c", `"${line}"`], {
      stdio,
      windowsVerbatimArguments: true,
    });
  }
  return spawnSync(editor, args, { stdio, shell: false });
};

/** Where VS Code, Insiders, and VSCodium put their CLI shim on Windows, per user and per machine. */
function windowsInstalls() {
  const roots = [
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs"),
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
  ].filter(Boolean);
  const builds = [
    ["VSCodium", "codium.cmd"],
    ["Microsoft VS Code", "code.cmd"],
    ["Microsoft VS Code Insiders", "code-insiders.cmd"],
  ];
  return roots.flatMap((root) => builds.map(([dir, cli]) => join(root, dir, "bin", cli)));
}

const exists = (editor) => {
  if (isPath(editor)) return existsSync(editor);
  // Windows CLIs on PATH are .cmd shims, which spawnSync cannot find by their bare name.
  const probe = windows ? `${editor}.cmd` : editor;
  const result = run(probe, ["--version"], "ignore");
  return !result.error && result.status === 0;
};
const resolveName = (editor) => (windows && !isPath(editor) ? `${editor}.cmd` : editor);
const install = (editor) => {
  console.log(`Installing into ${editor}…`);
  return run(resolveName(editor), ["--install-extension", vsix, "--force"], "inherit").status === 0;
};

const named = [
  ...process.argv.slice(2).map(unescape),
  // An editor named in the environment needs no npm argument forwarding at all.
  ...(process.env.WEBILOT_EDITOR ? [process.env.WEBILOT_EDITOR] : []),
];
const found = () =>
  [["codium", "code", "code-insiders"].find(exists), ...(windows ? windowsInstalls() : [])].find(
    (editor) => editor && (!isPath(editor) || existsSync(editor)),
  );
const targets = named.length ? named : [found()].filter(Boolean);
if (!targets.length) {
  console.error(`No codium, code, or code-insiders was found. Install manually: ${vsix}`);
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
