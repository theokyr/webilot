// Builds every workspace, then the browser bundle, then starts the web console.
// Spawns process.execPath with a resolved JS entry so there is no shell, no PATH
// quoting, and no .cmd shim to get wrong on Windows.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const tsc = require.resolve("typescript/bin/tsc");
const projects = [
  "packages/domain",
  "packages/core",
  "packages/infra",
  "packages/tui",
  "packages/cli",
  "packages/server",
];
const watch = process.argv.includes("--watch");
const rest = process.argv.slice(2).filter((argument) => argument !== "--watch");
const serverArgs = rest.length ? rest : ["."];
const run = (argv) => spawn(process.execPath, argv, { stdio: "inherit" });

if (watch) {
  run([tsc, "-b", ...projects, "--watch", "--preserveWatchOutput"]);
  run([tsc, "-p", "packages/web", "--watch", "--preserveWatchOutput"]);
  // node --watch reruns the same dist artifacts production serves, so there is no
  // second pipeline that can drift from the built one.
  run(["--watch", "packages/server/dist/bin.js", ...serverArgs]);
} else {
  const then = (previous, next) =>
    previous.on("exit", (code) => (code ? process.exit(code) : next()));
  then(run([tsc, "-b", ...projects]), () =>
    then(run([tsc, "-p", "packages/web"]), () =>
      run(["packages/server/dist/bin.js", ...serverArgs]),
    ),
  );
}
