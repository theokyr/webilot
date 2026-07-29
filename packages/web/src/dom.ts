/**
 * The only DOM constructors this application uses.
 *
 * Every string that reaches a node here goes through createTextNode or a property assignment, and
 * no helper accepts markup: there is no innerHTML, no insertAdjacentHTML, no createContextualFragment,
 * and no open attribute bag a caller could steer into one. That is structural rather than a
 * convention, because every summary, note, ask reason, argv element, suggested command, and
 * compaction digest rendered by this application was written by an untrusted web chat.
 */

/** Arrays nest, so a `.map()` can be handed over whole and `false`/`null` drop out of a ternary. */
export type Child = Node | string | number | false | null | undefined | readonly Child[];

/** A closed set. Anything not listed cannot be set on an element by this module. */
export interface Attrs {
  class?: string;
  id?: string;
  title?: string;
  role?: string;
  type?: string;
  name?: string;
  htmlFor?: string;
  value?: string;
  placeholder?: string;
  href?: string;
  download?: string;
  rows?: number;
  maxLength?: number;
  autocomplete?: string;
  spellcheck?: boolean;
  disabled?: boolean;
  hidden?: boolean;
  checked?: boolean;
  readOnly?: boolean;
  tabIndex?: number;
  /** Each key is rendered as `aria-<key>`. */
  aria?: Record<string, string>;
  /** Each key becomes a `data-*` attribute. */
  data?: Record<string, string>;
  /** Locally computed geometry only — meter widths, gutter sizes. Never a model-authored string. */
  style?: Record<string, string>;
  onClick?: (event: MouseEvent) => void;
  onInput?: (event: Event) => void;
  onChange?: (event: Event) => void;
  onKeyDown?: (event: KeyboardEvent) => void;
  onPaste?: (event: ClipboardEvent) => void;
  onFocus?: (event: FocusEvent) => void;
  onBlur?: (event: FocusEvent) => void;
}

// Same-document targets and locally minted blobs only. A model-authored string can never become a
// navigable scheme, so `javascript:`, `data:text/html`, and protocol-relative hosts are refused.
const SAFE_HREF = /^(?:\/(?!\/)|\.\/|#|blob:|data:text\/plain[,;])/;
const FOCUSABLE = "button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])";

function href(value: string): string {
  if (SAFE_HREF.test(value)) return value;
  throw new Error(`Refusing to render a link to an unsupported scheme: ${value.slice(0, 48)}`);
}

function apply(node: HTMLElement, attrs: Attrs): void {
  // `type` must land before `value`, and the key order in the literal belongs to the caller.
  if (attrs.type !== undefined) node.setAttribute("type", attrs.type);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || key === "type") continue;
    if (key === "class") node.className = value as string;
    else if (key === "role") node.setAttribute("role", value as string);
    else if (key === "href") node.setAttribute("href", href(value as string));
    else if (key === "aria")
      for (const [name, item] of Object.entries(value as Record<string, string>))
        node.setAttribute(`aria-${name}`, item);
    else if (key === "data")
      for (const [name, item] of Object.entries(value as Record<string, string>))
        node.dataset[name] = item;
    else if (key === "style")
      for (const [name, item] of Object.entries(value as Record<string, string>))
        node.style.setProperty(name, item);
    else if (key.startsWith("on"))
      node.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
    // Every remaining key is a property name fixed by Attrs above, so this assignment reaches no
    // attribute grammar and no markup sink: innerHTML is not among the names it can name.
    else (node as unknown as Record<string, unknown>)[key] = value;
  }
}

function push(parent: Node, children: readonly Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) push(parent, child as readonly Child[]);
    else
      parent.appendChild(
        typeof child === "object" ? (child as Node) : document.createTextNode(String(child)),
      );
  }
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Attrs | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) apply(node, attrs);
  push(node, children);
  return node;
}

export function text(value: string): Text {
  return document.createTextNode(value);
}

export function frag(...children: Child[]): DocumentFragment {
  const fragment = document.createDocumentFragment();
  push(fragment, children);
  return fragment;
}

/** Replaces a region's contents. The one sanctioned way for a view to repaint what it owns. */
export function mount(host: Element, ...children: Child[]): void {
  host.replaceChildren();
  push(host, children);
}

export function add(parent: Node, ...children: Child[]): void {
  push(parent, children);
}

export function qs<T extends Element = HTMLElement>(
  selector: string,
  root: ParentNode = document,
): T {
  const found = root.querySelector<T>(selector);
  if (!found) throw new Error(`The document is missing the element ${selector}`);
  return found;
}

/** Model-authored prose. Pair with a `.badge-untrusted`; the class carries the warning either way. */
export function untrusted(value: string, extra = ""): HTMLElement {
  return el("div", { class: `untrusted${extra ? ` ${extra}` : ""}` }, value);
}

/** A locally derived fact — a normalized path, a real token count, a computed digest. */
export function verified(value: string, extra = ""): HTMLElement {
  return el("div", { class: `verified${extra ? ` ${extra}` : ""}` }, value);
}

/**
 * Must be called inside the gesture that asked for the copy: Chromium expires transient
 * activation across an await, so a caller that fetches first has already lost it. False means the
 * caller must fall back to a `.copy-target` textarea the operator can select by hand.
 */
export async function copyText(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}

let closer: (() => void) | null = null;

/** One modal at a time, focus trapped, Escape and backdrop close, focus restored on close. */
export function openModal(
  build: (close: () => void) => Child,
  afterClose = (): void => undefined,
): void {
  closeModal();
  const host = qs<HTMLElement>("#modal");
  const previous = document.activeElement as HTMLElement | null;
  const box = el("div", { class: "modal", role: "dialog", aria: { modal: "true" }, tabIndex: -1 });
  const close = (): void => {
    if (closer !== close) return;
    closer = null;
    document.removeEventListener("keydown", onKey, true);
    host.replaceChildren();
    host.hidden = true;
    const replacement =
      previous?.isConnected === true
        ? previous
        : previous?.id
          ? document.getElementById(previous.id)
          : null;
    replacement?.focus();
    afterClose();
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === "Escape") return close();
    if (event.key !== "Tab") return;
    const items = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)];
    const first = items[0];
    const last = items[items.length - 1];
    if (!first || !last) return;
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === box)) last.focus();
    else if (!event.shiftKey && active === last) first.focus();
    else return;
    event.preventDefault();
  };
  push(box, [build(close)]);
  const heading = box.querySelector<HTMLElement>("h1, h2, h3");
  if (heading) {
    heading.id ||= `dialog-title-${Math.random().toString(36).slice(2)}`;
    box.setAttribute("aria-labelledby", heading.id);
  } else {
    box.setAttribute("aria-label", "Dialog");
  }
  mount(host, el("div", { class: "backdrop", onClick: close }), box);
  host.hidden = false;
  closer = close;
  document.addEventListener("keydown", onKey, true);
  (box.querySelector<HTMLElement>(FOCUSABLE) ?? box).focus();
}

export function closeModal(): void {
  closer?.();
}

export function tokens(count: number): string {
  return count < 1000 ? String(count) : `${(count / 1000).toFixed(count < 10000 ? 1 : 0)}k`;
}

export function bytes(count: number): string {
  if (count < 1024) return `${count} B`;
  const kib = count / 1024;
  return kib < 1024 ? `${kib.toFixed(kib < 10 ? 1 : 0)} KiB` : `${(kib / 1024).toFixed(1)} MiB`;
}

export function ago(at: string | number, now = Date.now()): string {
  const then = typeof at === "number" ? at : Date.parse(at);
  if (!Number.isFinite(then)) return "—";
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

export function clock(at: string | number): string {
  const then = typeof at === "number" ? at : Date.parse(at);
  if (!Number.isFinite(then)) return "—";
  return new Date(then).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
