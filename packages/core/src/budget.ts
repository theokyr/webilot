import type { ContextItem } from "@webilot/domain";
export interface PackResult {
  included: ContextItem[];
  omitted: ContextItem[];
  estimatedTokens: number;
}
export function packContext(items: ContextItem[], capacity: number, reserved: number): PackResult {
  if (capacity <= reserved)
    throw new Error("Token capacity is exhausted by reserved request and response space");
  let used = reserved;
  const included: ContextItem[] = [];
  const omitted: ContextItem[] = [];
  items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => b.item.priority - a.item.priority || a.index - b.index)
    .forEach(({ item }) => {
      if (used + item.estimatedTokens <= capacity) {
        included.push(item);
        used += item.estimatedTokens;
      } else omitted.push(item);
    });
  return { included, omitted, estimatedTokens: used };
}
