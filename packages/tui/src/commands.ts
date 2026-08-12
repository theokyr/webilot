export type ParsedCommand =
  { command: string; argument: string } | { command: "task"; argument: string };
export function parseCommand(input: string): ParsedCommand | null {
  const value = input.trim();
  if (!value) return null;
  if (!value.startsWith("/")) return { command: "task", argument: value };
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(value);
  if (!match) return null;
  return { command: match[1]!.toLowerCase(), argument: match[2] ?? "" };
}
export const HELP = `
/name <name>                 name the current session
/sessions                    list sessions (* is current)
/resume <name-or-id>         switch session
/new [name]                  create a session
/copy [name]                 copy task, criteria, system prompt, template, context, and skills
/task <text>                 set task (plain text also works)
/criteria <a | b>            set acceptance criteria
/system [text|off|reset]     show, edit, disable, or reset the thin system prompt
/edit                        edit task in $VISUAL or $EDITOR
/template <id>               implement | investigate | explain | repair-patch | review | compact
/add <path>[:start-end]      add source context
/remove <index-or-path>      remove source context
/clear                       clear source context
/context                     show selected context
/skills                      list available and selected skills
/skill add|remove <name>     change selected skills
/send                        build, review disclosure, and copy request
/copy-request [turn]         re-copy a built request; allocates no turn
/turns                       list open turns with age, destination, attempts
/label <turn> <text>         name a turn's destination chat
/discard <turn> [reason]     drop an open turn
/receive                     import and validate clipboard response
/rejection [copy|clear]      show, hand back, or drop the last refusal diagnostic
/asks                        list the ask ledger grouped by status
/grant <id> [path[:range]]   grant a context ask, optionally narrowed
/grant all                   grant every pending file ask in one gesture
/search <askId>              run a search ask locally and list its coordinates
/deny <id> <refusal>         refuse an ask with a typed refusal code
/run <askId>                 run an approved command ask (--allow-commands only)
/output <askId>              attach the clipboard as that ask's command output
/continuation clear          drop a carried continuation
/handoff arm|off|show        arm, disarm, or preview the handoff Markdown
/compact                     build a compaction turn
/check                       revalidate accepted patch
/apply                       review and explicitly apply accepted patch
/help                        show this help
/exit                        leave Webilot (/quit also works)`;
