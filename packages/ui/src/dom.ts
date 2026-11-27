/** The one DOM helper. Text children are always text nodes; nothing here assigns innerHTML. */

export type Child = Node | string | null | undefined | Child[];
export interface Attrs {
  class?: string;
  title?: string;
  placeholder?: string;
  rows?: number;
  type?: string;
  onClick?: (event: MouseEvent) => void;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Attrs | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) {
    if (attrs.class) node.className = attrs.class;
    if (attrs.title) node.title = attrs.title;
    if (attrs.placeholder && "placeholder" in node)
      (node as HTMLTextAreaElement).placeholder = attrs.placeholder;
    if (attrs.rows && node instanceof HTMLTextAreaElement) node.rows = attrs.rows;
    if (attrs.type && node instanceof HTMLButtonElement)
      node.type = attrs.type as "button" | "submit" | "reset";
    if (attrs.onClick) node.addEventListener("click", attrs.onClick as EventListener);
  }
  append(node, children);
  return node;
}

export function append(node: HTMLElement, children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined) continue;
    if (Array.isArray(child)) append(node, child);
    else node.append(child);
  }
}

export const fill = (node: HTMLElement, ...children: Child[]): void => {
  node.textContent = "";
  append(node, children);
};
