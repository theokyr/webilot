import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
function split(command: string): string[] {
  const matches = command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  return matches.map((x) => x.replace(/^(?:"(.*)"|'(.*)')$/, (_, a, b) => a ?? b));
}
export async function editText(previous: string): Promise<string> {
  const command = process.env.VISUAL ?? process.env.EDITOR;
  if (!command) throw new Error("Set $VISUAL or $EDITOR before using /edit");
  const dir = await mkdtemp(join(tmpdir(), "webilot-"));
  const path = join(dir, "task.txt");
  try {
    await writeFile(path, previous);
    const [program, ...args] = split(command);
    if (!program) throw new Error("Editor command is empty");
    const code = await new Promise<number>((resolve, reject) => {
      const child = spawn(program, [...args, path], { stdio: "inherit", windowsHide: false });
      child.on("error", reject);
      child.on("close", (c) => resolve(c ?? -1));
    });
    if (code) throw new Error(`Editor exited with status ${code}`);
    return await readFile(path, "utf8");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
