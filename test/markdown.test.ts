import assert from "node:assert/strict";
import test from "node:test";

/**
 * A minimal DOM stand-in: just enough of createElement/createTextNode/createDocumentFragment,
 * append, className, and textContent for the renderer to run under node --test. Appending a
 * fragment moves its children, exactly as the real DOM does.
 */
class FakeNode {
  children: FakeNode[] = [];
  className = "";
  private text = "";
  constructor(
    readonly tag: string,
    text = "",
  ) {
    this.text = text;
  }
  set textContent(value: string) {
    this.children = [];
    this.text = value;
  }
  get textContent(): string {
    if (this.tag === "#text") return this.text;
    return this.text + this.children.map((child) => child.textContent).join("");
  }
  append(...nodes: FakeNode[]): void {
    for (const node of nodes) {
      if (node.tag === "#fragment") {
        this.children.push(...node.children);
        node.children = [];
      } else this.children.push(node);
    }
  }
}

(globalThis as { document?: unknown }).document = {
  createElement: (tag: string) => new FakeNode(tag),
  createTextNode: (text: string) => new FakeNode("#text", text),
  createDocumentFragment: () => new FakeNode("#fragment"),
};

const { renderMarkdown } = await import("../packages/ui/src/markdown.js");

/** `<tag.class>children</tag>` for structure assertions; text nodes print bare. */
function show(node: FakeNode): string {
  if (node.tag === "#text") return node.textContent;
  const cls = node.className ? `.${node.className.split(" ").join(".")}` : "";
  return `<${node.tag}${cls}>${node.textContent && !node.children.length ? node.textContent : node.children.map(show).join("")}</${node.tag}>`;
}

const render = (text: string): string =>
  (renderMarkdown(text) as unknown as FakeNode).children.map(show).join("");

test("prose renders paragraphs with bold, italic, and inline code", () => {
  assert.equal(
    render("Fix the **budget** check in `pack()`.\n\nThen *retest*."),
    "<p.md-p>Fix the <strong>budget</strong> check in <code>pack()</code>.</p><p.md-p>Then <em>retest</em>.</p>",
  );
});

test("a fenced block keeps its body literal, including markup and markdown", () => {
  assert.equal(
    render('```ts\nconst a = "<img src=x>";\n**not bold**\n```'),
    '<pre.md-pre><code>const a = "<img src=x>";\n**not bold**</code></pre>',
  );
});

test("headings, lists, and quotes become structure", () => {
  assert.equal(
    render("## Plan\n- one\n- two\n1. first\n> careful"),
    "<div.md-h.md-h2>Plan</div><ul.md-list><li>one</li><li>two</li></ul><ol.md-list><li>first</li></ol><blockquote.md-quote>careful</blockquote>",
  );
});

test("a link renders as visible label plus URL, never as a live anchor", () => {
  const out = render("See [the docs](https://example.com/x).");
  assert.ok(!out.includes("<a"), "no anchor element may be created");
  assert.equal(
    out,
    "<p.md-p>See <span><span.md-link>the docs</span><span.md-url> (https://example.com/x)</span></span>.</p>",
  );
});

test("raw HTML in prose stays literal text", () => {
  assert.equal(
    render("hello <script>alert(1)</script>"),
    "<p.md-p>hello <script>alert(1)</script></p>",
  );
});

test("snake_case identifiers are not italicized", () => {
  assert.equal(render("use grant_all_asks here"), "<p.md-p>use grant_all_asks here</p>");
});
