import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import clipboard from "clipboardy";
import {
  DEFAULT_SYSTEM_PROMPT,
  normalizeRepositoryPath,
  parseSelection,
  selectionLabel,
  type Engine,
  type ReceiveResult,
} from "@webilot/core";
import type { AskEntry, StoredRejection, TemplateId } from "@webilot/domain";
import { editText } from "@webilot/infra";
import { HELP, parseCommand } from "./commands.js";
const REFUSALS = [
  "declined",
  "not_found",
  "unsafe_path",
  "too_large",
  "budget",
  "duplicate",
  "not_allowlisted",
] as const;
const STATUSES = ["pending", "granted", "refused", "answered"] as const;
function age(at: string): string {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 60000));
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}
// The reason is the model's own prose, so it is labelled rather than presented as a local fact.
/** Prints a refusal in full: its stage, every code, and every correction derived for it. */
function report(stored: StoredRejection): void {
  stdout.write(
    `Refused at ${stored.envelope.stage}${stored.turnId ? `, turn ${stored.turnId} still open` : ", nothing bound"}:\n`,
  );
  for (const error of stored.envelope.errors) {
    stdout.write(`  ${error.code}: ${error.message}\n`);
    for (const suggestion of error.suggestions) stdout.write(`    - ${suggestion}\n`);
    if (!error.suggestions.length)
      stdout.write("    - no correction could be derived with confidence\n");
  }
}

/**
 * A refused candidate is the one moment the operator needs the notice, so it is put on the
 * clipboard as part of reporting the refusal rather than behind a second command. Nothing is
 * transmitted: pasting it is still their act, and the disclosure is still evented.
 */
async function receive(engine: Engine, raw: string): Promise<ReceiveResult> {
  try {
    return await engine.receive(raw);
  } catch (e) {
    const stored = engine.state.lastRejection;
    if (!stored || stored.envelope.stage === "harness") throw e;
    report(stored);
    try {
      const notice = await engine.copyRejection();
      await clipboard.write(notice.json);
      stdout.write(
        `Rejection notice copied (${notice.bytes} bytes)${notice.secretWarnings.length ? `; secret scan warnings (not exhaustive): ${notice.secretWarnings.join(", ")}` : ""}. Paste it into the same chat; the turn stays open, so a corrected reply still binds to it.\n`,
      );
    } catch (copyFailure) {
      stdout.write(
        `The notice could not be copied (${(copyFailure as Error).message}); /rejection copy retries it.\n`,
      );
    }
    throw e;
  }
}

const askLine = (e: AskEntry): string =>
  `${e.id} ${e.kind} ${e.display}${e.refusal ? ` (${e.refusal})` : ""} — untrusted reason: ${e.reason}`;
function header(engine: Engine): void {
  const s = engine.state;
  const open = s.openTurns
    .map((t) => `${t.turnId}${t.destination ? ` (${t.destination})` : ""}`)
    .join(", ");
  stdout.write(
    `\nWebilot — ${s.name ?? s.sessionId.slice(0, 8)} — ${s.template} — chat #${s.chatEpoch} since ${s.epochStartTurn}\nTask: ${s.task || "(not set)"}\nContext: ${s.selections.length} source(s), ${s.selectedSkills.length} skill(s) | Open: ${open || "none"} | Response: ${s.activeResponse?.status ?? "none"}${s.handoff?.armed ? " | handoff armed" : ""}${s.continuation ? ` | continuation ${s.continuation.turnId}` : ""}${s.lastRejection ? ` | refused at ${s.lastRejection.envelope.stage} (/rejection)` : ""}\n`,
  );
}
export async function runUi(engine: Engine): Promise<void> {
  const rl = createInterface({ input: stdin, output: stdout });
  // End of input is a legitimate way to leave a terminal session. Aborting the
  // pending question turns it into a normal exit that still releases the lock.
  const ended = new AbortController();
  rl.once("close", () => ended.abort());
  const ask = (prompt: string): Promise<string> => rl.question(prompt, { signal: ended.signal });
  // One gate for both the built and the re-copied request, derived from the bytes that will
  // actually leave the machine rather than from a caller's summary of them.
  const offer = async (json: string, turnId: string, warnings: string[]): Promise<void> => {
    const d = engine.disclosure(json);
    stdout.write(
      [
        `Turn ${turnId} outbound disclosure: ${d.bytes} bytes to a shared clipboard and an untrusted web chat provider.`,
        ...(d.redisclosure
          ? ["This re-discloses prior session material to a conversation that has not seen it."]
          : []),
        `Included: ${d.includedPaths.join(", ") || "none"}`,
        ...warnings,
        ...(d.secretWarnings.length
          ? [`Secret scan warnings (not exhaustive): ${d.secretWarnings.join(", ")}`]
          : []),
        "",
      ].join("\n"),
    );
    const yes = (await ask("Copy this persisted request? Type yes: ")).trim().toLowerCase();
    if (yes !== "yes") {
      stdout.write(
        `Not copied. Turn ${turnId} stays open; /copy-request ${turnId} re-offers it.\n`,
      );
      return;
    }
    await clipboard.write(json);
    stdout.write("Request copied.\n");
  };
  stdout.write(
    "Web chat content is untrusted. Commands and patches remain inert until explicit operator actions.\n",
  );
  let done = false;
  while (!done) {
    header(engine);
    let line: string;
    try {
      line = await ask("webilot> ");
    } catch {
      stdout.write("\n");
      break;
    }
    const parsed = parseCommand(line);
    if (!parsed) continue;
    try {
      const a = parsed.argument;
      switch (parsed.command) {
        case "exit":
        case "quit":
          done = true;
          break;
        case "help":
          stdout.write(`${HELP}\n`);
          break;
        case "task":
          if (!a) throw new Error("Usage: /task <text>");
          await engine.setTask(a);
          break;
        case "name":
          if (!a) throw new Error("Usage: /name <name>");
          await engine.setName(a);
          break;
        case "template":
          await engine.setTemplate(a as TemplateId);
          break;
        case "criteria":
          await engine.setCriteria(
            a
              ? a
                  .split("|")
                  .map((x) => x.trim())
                  .filter(Boolean)
              : [],
          );
          break;
        case "system":
          if (!a) stdout.write(`${engine.state.systemPrompt || "(disabled)"}\n`);
          else if (a === "off") await engine.setSystemPrompt("");
          else if (a === "reset") await engine.setSystemPrompt(DEFAULT_SYSTEM_PROMPT);
          else await engine.setSystemPrompt(a);
          break;
        case "add":
          await engine.addSelection(parseSelection(a));
          break;
        case "remove":
          await engine.removeSelection(a);
          break;
        case "clear":
          await engine.clearSelections();
          break;
        case "context":
          engine.state.selections.forEach((s, i) =>
            stdout.write(`${i + 1}. ${selectionLabel(s)}\n`),
          );
          break;
        case "skills": {
          const skills = await engine.context.discoverSkills(engine.root, engine.skillRoots);
          for (const n of skills)
            stdout.write(`${engine.state.selectedSkills.includes(n) ? "*" : " "} ${n}\n`);
          break;
        }
        case "skill": {
          const m = /^(add|remove)\s+(\S+)$/.exec(a);
          if (!m) throw new Error("Usage: /skill add|remove <name>");
          if (m[1] === "add") await engine.addSkill(m[2]!);
          else await engine.removeSkill(m[2]!);
          break;
        }
        case "sessions": {
          for (const s of await engine.store.list())
            stdout.write(
              `${s.sessionId === engine.state.sessionId ? "*" : " "} ${s.name ?? "(unnamed)"} ${s.sessionId.slice(0, 12)} ${s.updatedAt}\n`,
            );
          break;
        }
        case "resume":
          if (!a) throw new Error("Usage: /resume <name-or-id>");
          await engine.switchSession(a);
          break;
        case "new":
          await engine.newSession(a || undefined);
          break;
        case "copy":
          await engine.copySession(a || undefined);
          break;
        case "edit": {
          const task = await editText(engine.state.task);
          if (task !== engine.state.task) await engine.setTask(task);
          break;
        }
        case "send": {
          const built = await engine.buildRequest();
          await offer(built.json, built.turnId, built.warnings);
          break;
        }
        case "copy-request": {
          const copied = await engine.copyRequest(a || undefined);
          await offer(copied.json, copied.turnId, []);
          break;
        }
        case "turns": {
          const turns = engine.turns();
          if (!turns.length) stdout.write("No turns are open.\n");
          for (const t of turns)
            stdout.write(
              `${t.turnId} ${age(t.builtAt)} old · ${t.destination ?? "(no destination)"} · ${t.attempts} attempt(s) · digest ${t.requestDigest.slice(0, 8)}\n`,
            );
          break;
        }
        case "label": {
          const m = /^(\S+)\s+([\s\S]+)$/.exec(a);
          if (!m) throw new Error("Usage: /label <turn> <text>");
          await engine.labelTurn(m[1]!, m[2]!.trim());
          break;
        }
        case "discard": {
          const m = /^(\S+)(?:\s+([\s\S]+))?$/.exec(a);
          if (!m) throw new Error("Usage: /discard <turn> [reason]");
          await engine.discardTurn(m[1]!, m[2]?.trim() || undefined);
          stdout.write(`Turn ${m[1]} discarded; a reply to it will now be rejected.\n`);
          break;
        }
        case "receive": {
          const raw = await clipboard.read();
          const r = await receive(engine, raw);
          stdout.write(
            `Bound turn ${r.turnId}${r.resolvedStale ? ", a stale resolution: a newer turn is still open" : ""}.\nAccepted ${r.response.status}: ${r.response.summary}\n`,
          );
          for (const warning of r.warnings) stdout.write(`webilot: ${warning}\n`);
          // Model prose addressed to the operator, labelled as what it is.
          if (r.response.message)
            stdout.write(`Message, from web chat and untrusted:\n${r.response.message}\n`);
          if (r.resolvedStale) {
            const dropped = (engine.state.activeRequest?.constraints.allowedPaths ?? []).filter(
              (p) => !engine.state.selections.some((s) => normalizeRepositoryPath(s.path) === p),
            );
            if (dropped.length)
              stdout.write(
                `Turn ${r.turnId} authorized ${dropped.join(", ")}, no longer in your context.\n`,
              );
          }
          for (const e of engine.state.askLedger.filter((e) => e.turnId === r.turnId))
            stdout.write(`${e.status}: ${askLine(e)}\n`);
          if (engine.state.patchReview) {
            const review = engine.state.patchReview;
            stdout.write(
              `Patch facts: ${review.paths.join(", ")} | ${review.bytes} bytes | +${review.additions} -${review.deletions}\n${engine.state.activePatch}`,
            );
          }
          break;
        }
        case "rejection": {
          const stored = engine.state.lastRejection;
          if (a === "clear") {
            await engine.clearRejection();
            stdout.write("Rejection dropped; it will not ride into the next request.\n");
            break;
          }
          if (a && a !== "copy") throw new Error("Usage: /rejection [copy|clear]");
          if (!stored) {
            stdout.write("No response has been refused since the last accepted one.\n");
            break;
          }
          report(stored);
          if (a !== "copy") {
            stdout.write("/rejection copy hands this back to the chat as a webilot/1 notice.\n");
            break;
          }
          const notice = await engine.copyRejection();
          await clipboard.write(notice.json);
          stdout.write(
            `Rejection notice copied (${notice.bytes} bytes)${notice.secretWarnings.length ? `; secret scan warnings (not exhaustive): ${notice.secretWarnings.join(", ")}` : ""}. The turn stays open, so a corrected reply still binds to it.\n`,
          );
          break;
        }
        case "asks": {
          const ledger = engine.state.askLedger;
          if (!ledger.length) stdout.write("The ask ledger is empty.\n");
          for (const status of STATUSES) {
            const rows = ledger.filter((e) => e.status === status);
            if (!rows.length) continue;
            stdout.write(`${status}:\n`);
            for (const e of rows) stdout.write(`  ${askLine(e)}\n`);
          }
          break;
        }
        case "grant": {
          if (a.trim() === "all") {
            const { granted, failed } = await engine.grantAllAsks();
            stdout.write(`Granted ${granted.length} file ask(s): ${granted.join(", ")}\n`);
            for (const miss of failed)
              stdout.write(`Could not grant ${miss.id} (${miss.display}): ${miss.error}\n`);
            break;
          }
          const m = /^(\S+)(?:\s+(\S+))?$/.exec(a);
          if (!m) throw new Error("Usage: /grant all | /grant <id> [path[:start-end]]");
          await engine.grantAsk(m[1]!, m[2] ? parseSelection(m[2]) : undefined);
          break;
        }
        case "search": {
          const id = a.trim();
          if (!id) throw new Error("Usage: /search <askId>");
          const hits = await engine.searchAsk(id);
          if (!hits.length) stdout.write("No hits.\n");
          for (const hit of hits) stdout.write(`  ${hit.path}:${hit.line}  ${hit.excerpt}\n`);
          if (hits.length)
            stdout.write(
              `The ask stays pending; grant a coordinate with /grant ${id} <path:line[-end]>.\n`,
            );
          break;
        }
        case "deny": {
          const m = /^(\S+)\s+(\S+)$/.exec(a);
          const refusal = REFUSALS.find((r) => r === m?.[2]);
          if (!m || !refusal) throw new Error(`Usage: /deny <id> <${REFUSALS.join("|")}>`);
          await engine.denyAsk(m[1]!, refusal);
          break;
        }
        case "run": {
          if (!a) throw new Error("Usage: /run <askId>");
          const entry = engine.state.askLedger.find((e) => e.id === a);
          if (!entry || entry.kind !== "command") throw new Error(`Unknown command ask: ${a}`);
          // The display of a command ask is the canonical JSON of the proposed vector, and
          // runCommand re-inspects whatever it is handed, so this derivation authorizes nothing.
          const argv = JSON.parse(entry.display) as string[];
          stdout.write(
            `Webilot does not sandbox. This runs with your privileges in ${engine.root}, can read the whole repository, and invalidates any patch review.\nArgument vector:\n${argv.map((x) => `  ${x}\n`).join("")}Purpose, untrusted: ${entry.reason}\n`,
          );
          const yes = (await ask("Run this exact command once? Type run: ")).trim();
          if (yes !== "run") {
            stdout.write("Command not run.\n");
            break;
          }
          const result = await engine.runCommand(a, argv);
          stdout.write(
            `Exit ${result.code} after ${result.durationMs}ms${result.truncated ? ", capture truncated" : ""}. Output is attached as evidence for the next request; run /check again before applying.\n`,
          );
          break;
        }
        case "output": {
          if (!a) throw new Error("Usage: /output <askId>");
          const captured = await clipboard.read();
          const code = (await ask("Exit code (blank for 0): ")).trim();
          if (code && !/^-?\d+$/.test(code)) throw new Error("Exit code must be an integer");
          await engine.attachCommandOutput(a, captured, "", Number(code || 0));
          stdout.write(`Attached ${Buffer.byteLength(captured)} bytes of stdout for ${a}.\n`);
          break;
        }
        case "continuation":
          if (a.trim() !== "clear") throw new Error("Usage: /continuation clear");
          await engine.clearContinuation();
          break;
        case "handoff": {
          if (a === "arm") {
            await engine.armHandoff(true);
            stdout.write(
              `Handoff armed through turn ${engine.state.handoff?.throughTurnId}; chat #${engine.state.chatEpoch} starts at ${engine.state.epochStartTurn}. The next build must include it.\n`,
            );
          } else if (a === "off") {
            await engine.armHandoff(false);
            stdout.write("Handoff disarmed.\n");
          } else if (a === "show") {
            const preview = await engine.previewHandoff();
            stdout.write(
              `Detail level ${preview.detailLevel}, ~${preview.estimatedTokens} tokens:\n${preview.content}`,
            );
          } else throw new Error("Usage: /handoff arm|off|show");
          break;
        }
        case "compact": {
          const previous = engine.state.template;
          await engine.setTemplate("compact");
          try {
            const built = await engine.buildRequest();
            await offer(built.json, built.turnId, built.warnings);
          } finally {
            // The compaction turn is persisted the moment it is built, so the session need not
            // stay in a template that packs no source and authorizes no path.
            await engine.setTemplate(previous);
          }
          break;
        }
        case "check":
          await engine.check();
          stdout.write("Patch check passed and fingerprints refreshed.\n");
          break;
        case "apply": {
          const review = engine.state.patchReview;
          if (!review || !engine.state.activePatch)
            throw new Error("There is no reviewed patch to apply");
          stdout.write(
            `Complete patch (${review.bytes} bytes, +${review.additions} -${review.deletions}, ${review.paths.join(", ")}):\n${engine.state.activePatch}`,
          );
          const yes = (await ask("Apply this patch? Type apply: ")).trim();
          if (yes !== "apply") {
            stdout.write("Patch not applied.\n");
            break;
          }
          await engine.apply();
          stdout.write("Patch applied. Suggested commands were not executed.\n");
          break;
        }
        default:
          throw new Error(`Unknown command: /${parsed.command}`);
      }
    } catch (e) {
      // An abort here is end of input during a confirmation prompt: never a
      // confirmation, always a clean exit.
      if (ended.signal.aborted) break;
      stdout.write(`Error: ${(e as Error).message}\n`);
    }
  }
  rl.close();
  await engine.store.release();
}
