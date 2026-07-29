import { estimateTokens } from "./context.js";
import type { ContextItem } from "@webilot/domain";

/** Read by infra from ${XDG_CONFIG_HOME:-~/.config}/webilot/commands.json; never from the repository. */
export interface CommandAllowlist {
  [repositoryRoot: string]: string[][];
}
export interface CommandDecision {
  allowed: boolean;
  reason?: string;
  program?: string;
}
export const COMMAND_ALLOWLIST_FILE = "webilot/commands.json";
/** Inherited verbatim. PATH is not among them: it is constructed, see `commandEnv`. */
export const COMMAND_ENV_KEYS = ["HOME", "LANG", "TZ"] as const;
export const COMMAND_LIMITS = { maxBytes: 65536, timeoutMs: 120000 } as const;
const UNIX_PATH = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"];
const DARWIN_PATH = ["/opt/homebrew/bin", "/opt/homebrew/sbin", ...UNIX_PATH];
const WINDOWS_PATH = ["\\system32", "", "\\system32\\Wbem", "\\system32\\WindowsPowerShell\\v1.0"];
const WINDOWS_ROOT = "C:\\Windows";

const FORBIDDEN = new Set([
  "sudo",
  "doas",
  "su",
  "env",
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "fish",
  "pwsh",
  "powershell",
  "cmd",
  "node",
  "nodejs",
  "deno",
  "bun",
  "npx",
  "pnpx",
  "bunx",
  "python",
  "python2",
  "python3",
  "ruby",
  "perl",
  "php",
  "lua",
  "tsx",
  "ts-node",
  "curl",
  "wget",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "nc",
  "ncat",
  "netcat",
  "telnet",
  "xargs",
  "find",
]);
const GIT_READ_ONLY = new Set([
  "blame",
  "cat-file",
  "describe",
  "diff",
  "for-each-ref",
  "grep",
  "log",
  "ls-files",
  "ls-tree",
  "rev-parse",
  "shortlog",
  "show",
  "status",
]);

export function inspectArgv(argv: string[]): CommandDecision {
  const program = argv[0];
  if (!program) return { allowed: false, reason: "A command must name a program" };
  if (argv.some((a) => a.includes("\0")))
    return { allowed: false, reason: "Command arguments must not contain NUL" };
  if (
    program.includes("/") ||
    program.includes("\\") ||
    program.includes("..") ||
    program.startsWith("-") ||
    /^[A-Za-z]:/.test(program)
  )
    return {
      allowed: false,
      reason: `Program must be a bare name resolved from the constructed PATH, not a path chosen by the model: ${program}`,
    };
  if (!/^[A-Za-z0-9._+-]+$/.test(program))
    return { allowed: false, reason: `Program name contains unsupported characters: ${program}` };
  const name = program.toLowerCase();
  if (FORBIDDEN.has(name))
    return { allowed: false, reason: `Program is never executable by Webilot: ${program}` };
  if (name === "git") {
    const sub = argv[1];
    // git rewrites the worktree, so the subcommand is the policy surface, and an option
    // before it (-c, -C, --exec-path) would move both the repository and the configuration.
    if (sub === undefined || sub.startsWith("-") || !GIT_READ_ONLY.has(sub))
      return {
        allowed: false,
        reason: `Only read-only git subcommands are permitted: ${[...GIT_READ_ONLY].join(", ")}`,
      };
  }
  return { allowed: true, program };
}

export const commandAllowlistFor = (
  allowlist: CommandAllowlist,
  repositoryRoot: string,
): string[][] => allowlist[repositoryRoot] ?? [];

export function isOffered(argv: string[], allowlist: string[][]): boolean {
  return allowlist.some(
    (prefix) =>
      prefix.length > 0 &&
      prefix.length <= argv.length &&
      prefix.every((token, i) => token === argv[i]),
  );
}

/** Windows environment names are case-insensitive; a plain object carrying them is not. */
function windowsValue(base: NodeJS.ProcessEnv, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(base)) if (key.toLowerCase() === wanted) return value;
  return undefined;
}

function windowsRoot(base: NodeJS.ProcessEnv): string {
  const named = windowsValue(base, "SystemRoot") ?? windowsValue(base, "windir") ?? "";
  // Only a drive-rooted, traversal-free value is usable; anything else falls back rather than
  // letting the environment relocate what "the system directory" means.
  return /^[A-Za-z]:\\/.test(named) && !named.includes("..")
    ? named.replace(/\\+$/, "")
    : WINDOWS_ROOT;
}

function systemPath(base: NodeJS.ProcessEnv): string {
  if (process.platform === "win32")
    return WINDOWS_PATH.map((suffix) => `${windowsRoot(base)}${suffix}`).join(";");
  return (process.platform === "darwin" ? DARWIN_PATH : UNIX_PATH).join(":");
}

/**
 * The approved program resolves through this PATH, never the operator's. The documented launch
 * is `npm run web -- .`, and npm prepends the repository's own `node_modules/.bin` to PATH, so
 * an inherited PATH would resolve an approved bare name through a directory the repository
 * controls — precisely the "program chosen by whoever wrote the repository" case that the
 * bare-name rule in `inspectArgv` exists to prevent. Every entry below is therefore a hardcoded
 * absolute system directory, so no repository path can appear on it whatever the operator's
 * shell, cwd, or package manager did. Do not "simplify" this back to `base.PATH`: a tool that
 * becomes unreachable is the correct trade, and the operator can install it on the system PATH.
 */
export function commandEnv(base: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = { PATH: systemPath(base) };
  for (const key of COMMAND_ENV_KEYS) {
    const value = base[key];
    if (value !== undefined) env[key] = value;
  }
  if (process.platform === "win32") {
    // Pinned for the same reason as PATH: extension order decides what a bare name resolves to,
    // and system32 binaries fail without SystemRoot.
    env.PATHEXT = ".COM;.EXE;.BAT;.CMD";
    env.SystemRoot = windowsRoot(base);
  }
  return env;
}

export function commandsPolicyItem(allowlist: string[][], index: number): ContextItem | undefined {
  // A prefix the floor policy rejects is never offerable, so advertising it would only buy
  // turns spent proposing commands that cannot run.
  const offerable = allowlist.filter((prefix) => inspectArgv(prefix).allowed);
  if (!offerable.length) return undefined;
  const content = [
    "You may propose a request_command action whose argv begins with one of the prefixes below; any other command is refused before an operator sees it. Nothing runs automatically: the operator either runs one command after an explicit approval or pastes the output back to you.",
    ...offerable.map((prefix) => `- ${JSON.stringify(prefix)}`),
  ].join("\n");
  return {
    id: `policy-commands-${index}`,
    kind: "instruction",
    label: "policy:commands",
    content,
    priority: 100,
    estimatedTokens: estimateTokens(content),
  };
}
