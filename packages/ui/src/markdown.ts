/**
 * A deliberately small markdown renderer for model prose.
 *
 * Everything it emits is built with createElement and textContent — no innerHTML, no raw HTML
 * passthrough, ever — so the webview's rule that model-authored strings render as text holds:
 * markdown here only chooses which text nodes go inside which elements. HTML tags in the input
 * stay visible as literal text. Links are rendered as label plus visible URL, never as a live
 * anchor, because an untrusted href is a navigation the operator never reviewed.
 *
 * Supported blocks: paragraphs, #–###### headings, fenced code, `-`/`*`/`+` and `1.` lists,
 * `>` quotes, and thematic breaks. Supported inline: `code`, **bold**, *italic*, [label](url).
 * Everything else is plain text, which is the safe rendering of anything ambiguous.
 */

const FENCE = /^(```|~~~)\s*\S*\s*$/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const BULLET = /^\s{0,3}[-*+]\s+(.*)$/;
const NUMBERED = /^\s{0,3}\d{1,9}[.)]\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const RULE = /^\s{0,3}([-*_])\s*(?:\1\s*){2,}$/;

interface InlinePattern {
  regex: RegExp;
  render: (match: RegExpExecArray) => Node;
}

const INLINE: InlinePattern[] = [
  {
    // Inline code first: its body is literal and no other pattern may fire inside it.
    regex: /`([^`\n]+)`/,
    render: (match) => {
      const node = document.createElement("code");
      node.textContent = match[1]!;
      return node;
    },
  },
  {
    regex: /\*\*([^*\n]+)\*\*/,
    render: (match) => {
      const node = document.createElement("strong");
      node.append(...inline(match[1]!));
      return node;
    },
  },
  {
    // No underscore emphasis on purpose: prose about code is full of snake_case identifiers.
    regex: /\*([^*\s][^*\n]*)\*/,
    render: (match) => {
      const node = document.createElement("em");
      node.append(...inline(match[1]!));
      return node;
    },
  },
  {
    regex: /\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/,
    render: (match) => {
      const node = document.createElement("span");
      const label = document.createElement("span");
      label.className = "md-link";
      label.append(...inline(match[1]!));
      const url = document.createElement("span");
      url.className = "md-url";
      url.textContent = ` (${match[2]!})`;
      node.append(label, url);
      return node;
    },
  },
];

function inline(text: string): Node[] {
  const nodes: Node[] = [];
  let rest = text;
  while (rest.length) {
    let earliest: { index: number; length: number; node: Node } | undefined;
    for (const pattern of INLINE) {
      const match = pattern.regex.exec(rest);
      if (!match) continue;
      if (!earliest || match.index < earliest.index)
        earliest = { index: match.index, length: match[0].length, node: pattern.render(match) };
    }
    if (!earliest) {
      nodes.push(document.createTextNode(rest));
      break;
    }
    if (earliest.index > 0) nodes.push(document.createTextNode(rest.slice(0, earliest.index)));
    nodes.push(earliest.node);
    rest = rest.slice(earliest.index + earliest.length);
  }
  return nodes;
}

/** Inline-renders each line of a block, joined by <br>, so intentional breaks survive. */
function lines(block: string[]): Node[] {
  const nodes: Node[] = [];
  block.forEach((line, index) => {
    if (index > 0) nodes.push(document.createElement("br"));
    nodes.push(...inline(line));
  });
  return nodes;
}

export function renderMarkdown(text: string): DocumentFragment {
  const out = document.createDocumentFragment();
  const rows = text.split("\n");
  let i = 0;
  const paragraph: string[] = [];
  const flush = (): void => {
    if (!paragraph.length) return;
    const node = document.createElement("p");
    node.className = "md-p";
    node.append(...lines(paragraph));
    out.append(node);
    paragraph.length = 0;
  };
  while (i < rows.length) {
    const row = rows[i]!;
    if (!row.trim()) {
      flush();
      i++;
      continue;
    }
    const fence = FENCE.exec(row);
    if (fence) {
      flush();
      const body: string[] = [];
      i++;
      while (i < rows.length && !rows[i]!.startsWith(fence[1]!)) body.push(rows[i++]!);
      i++; // the closing fence, or one past the end of an unclosed block
      const pre = document.createElement("pre");
      pre.className = "md-pre";
      const code = document.createElement("code");
      code.textContent = body.join("\n");
      pre.append(code);
      out.append(pre);
      continue;
    }
    const heading = HEADING.exec(row);
    if (heading) {
      flush();
      const node = document.createElement("div");
      node.className = `md-h md-h${heading[1]!.length}`;
      node.append(...inline(heading[2]!));
      out.append(node);
      i++;
      continue;
    }
    if (RULE.test(row)) {
      flush();
      out.append(document.createElement("hr"));
      i++;
      continue;
    }
    const bullet = BULLET.exec(row) ? "ul" : NUMBERED.exec(row) ? "ol" : undefined;
    if (bullet) {
      flush();
      const list = document.createElement(bullet);
      list.className = "md-list";
      const pattern = bullet === "ul" ? BULLET : NUMBERED;
      let item: RegExpExecArray | null;
      while (i < rows.length && (item = pattern.exec(rows[i]!)) !== null) {
        const li = document.createElement("li");
        li.append(...inline(item[1]!));
        list.append(li);
        i++;
      }
      out.append(list);
      continue;
    }
    if (QUOTE.test(row)) {
      flush();
      const quote = document.createElement("blockquote");
      quote.className = "md-quote";
      const body: string[] = [];
      let match: RegExpExecArray | null;
      while (i < rows.length && (match = QUOTE.exec(rows[i]!)) !== null) {
        body.push(match[1]!);
        i++;
      }
      quote.append(...lines(body));
      out.append(quote);
      continue;
    }
    paragraph.push(row);
    i++;
  }
  flush();
  return out;
}
