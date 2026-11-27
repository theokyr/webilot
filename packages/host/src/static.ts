import { readFile, realpath, stat } from "node:fs/promises";
import { extname, join, sep } from "node:path";
import { CSP } from "./guard.js";
import type { Reply } from "./router.js";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/vnd.microsoft.icon",
  ".woff2": "font/woff2",
};

/** The whole mount table: `/` → index.html, and the bundle's own two files. Nothing else. */
const MOUNTS: Record<string, string> = {
  "/": "index.html",
  "/ui.js": "ui.js",
  "/ui.css": "ui.css",
  "/ui.js.map": "ui.js.map",
};
function target(pathname: string): string | undefined {
  return Object.hasOwn(MOUNTS, pathname) ? MOUNTS[pathname] : undefined;
}

/** Undefined means "nothing to serve here"; the caller turns that into 404. Never lists. */
export async function serveStatic(webRoot: string, pathname: string): Promise<Reply | undefined> {
  const relative = target(pathname);
  if (relative === undefined) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0")) return undefined;
  // An allowlist, never content sniffing: an unlisted extension is not served at all, so a
  // file that happens to sit under the web root cannot be handed out under a guessed type.
  const type = TYPES[extname(decoded).toLowerCase()];
  if (!type) return undefined;
  let root: string;
  let path: string;
  try {
    root = await realpath(webRoot);
    // Containment is checked after realpath so a symlink under the web root cannot escape it.
    path = await realpath(join(root, decoded));
    if (path !== root && !path.startsWith(root + sep)) return undefined;
    if (!(await stat(path)).isFile()) return undefined;
  } catch {
    return undefined;
  }
  return {
    status: 200,
    body: await readFile(path),
    type,
    headers: type.startsWith("text/html") ? { "content-security-policy": CSP } : {},
  };
}
