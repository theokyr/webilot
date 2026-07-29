export interface Repair {
  code: "array-bracket-escape" | "backtick-string-escape";
  position: number;
}
export function decodeFrame(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) return trimmed;
  const match = /^\s*```json\r?\n([\s\S]*?)\r?\n```[ \t\r\n]*$/.exec(raw);
  if (!match || match[1]!.includes("```"))
    throw new Error(
      "Response must be exactly one raw JSON object or fenced json block with no surrounding content",
    );
  return match[1]!;
}
export function repairTransport(input: string): { text: string; repairs: Repair[] } {
  let output = "";
  let inString = false;
  let escaped = false;
  const repairs: Repair[] = [];
  for (let i = 0; i < input.length; i++) {
    const char = input[i]!;
    const next = input[i + 1];
    if (!inString && !escaped && char === "\\" && (next === "[" || next === "]")) {
      repairs.push({ code: "array-bracket-escape", position: i });
      continue;
    }
    if (inString && !escaped && char === "\\" && next === "`") {
      repairs.push({ code: "backtick-string-escape", position: i });
      continue;
    }
    output += char;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
  }
  return { text: output, repairs };
}
export function nearMisses(input: string): number[] {
  const positions: number[] = [];
  let inString = false,
    escaped = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (!inString && !escaped && c === "\\" && /[{}(),:]/.test(input[i + 1] ?? ""))
      positions.push(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
  }
  return positions;
}
