// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Editing the RENDERED document: a block the reader sees (a paragraph, a heading, a list item's text, a table cell)
// back to the Markdown it came from. The Markdown is the document; the page only shows it. An edit replaces that
// block's own text in the source, and every other line keeps its bytes.
//
// Three steps, each usable on its own:
//   locateBlock      where a block's text is in the source, line by line, with what stands before it (`> `, `- `, `## `)
//   inlineMarkdown   the text of an edited element as Markdown
//   replaceBlock     the source with that text put back
// The DOM is only read here. RenderedMarkdown.tsx does the typing.

import { parseTokens, renderInlineMarkdown } from "./markdown";

/** A block of the rendered page, by the source line it starts on. `cell` is the index of a table cell in that row. */
export interface BlockRef {
  kind: "text" | "heading" | "cell";
  line: number;
  cell?: number;
}

/** Where a block's text is: `count` lines from `line`, each `prefix + text + suffix`. */
export interface BlockSpan {
  kind: BlockRef["kind"];
  line: number;
  count: number;
  /** What stands before the first line's text, and before every further one. */
  first: string;
  rest: string;
  /** What follows the last line's text: a closing `##`, or a table row's remaining cells. */
  suffix: string;
  /** "\r" in a file with Windows line ends. */
  eol: string;
  /** The block's text, as Markdown. */
  content: string;
}

// What can stand before a block's text: indentation, quote marks, list markers, a heading's hashes.
const LEAD = /^(?:\s|>|[-+*](?=\s)|\d{1,9}[.)](?=\s)|#{1,6}(?=\s))*$/;
const TAIL = /^\s*#*\s*$/;

/** The cells of a table row, as [from, to) of their trimmed text. Split as markdown-it does: at every `|` not escaped. */
function cellRanges(row: string): Array<[number, number]> {
  const bars: number[] = [];
  for (let i = 0; i < row.length; i++) {
    if (row[i] === "\\") i++;
    else if (row[i] === "|") bars.push(i);
  }
  const edges = [-1, ...bars, row.length];
  const cells: Array<[number, number]> = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    let from = edges[i]! + 1;
    let to = edges[i + 1]!;
    while (from < to && /\s/.test(row[from]!)) from++;
    while (to > from && /\s/.test(row[to - 1]!)) to--;
    cells.push([from, to]);
  }
  // A bar at either end of the row holds no cell outside it.
  if (cells.length > 1 && row.slice(0, edges[1]).trim() === "") cells.shift();
  if (cells.length > 1 && row.slice(edges[edges.length - 2]! + 1).trim() === "") cells.pop();
  return cells;
}

/** The block's place in the source, or null when its text does not stand there as a plain run of lines. */
export function locateBlock(body: string, ref: BlockRef): BlockSpan | null {
  const tokens = parseTokens(body);
  const lines = body.split("\n");
  if (ref.kind === "cell") {
    const at = tokens.findIndex((t) => t.type === "tr_open" && t.map?.[0] === ref.line);
    if (at < 0) return null;
    let n = -1;
    let content: string | null = null;
    for (let i = at + 1; i < tokens.length && tokens[i]!.type !== "tr_close"; i++) {
      if (tokens[i]!.type !== "td_open" && tokens[i]!.type !== "th_open") continue;
      if (++n === ref.cell) content = tokens[i + 1]!.content;
    }
    const raw = lines[ref.line];
    if (content === null || raw === undefined) return null;
    // A table in a quote or a list has that lead before its first bar; it stays in `first`.
    const lead = /^[\s>]*/.exec(raw)![0];
    const range = cellRanges(raw.slice(lead.length))[ref.cell!];
    if (!range) return null;
    const [from, to] = [range[0] + lead.length, range[1] + lead.length];
    // markdown-it gives a cell's content with its bars unescaped.
    if (raw.slice(from, to).replace(/\\\|/g, "|") !== content) return null;
    return { kind: "cell", line: ref.line, count: 1, first: raw.slice(0, from), rest: "", suffix: raw.slice(to), eol: "", content };
  }
  const open = ref.kind === "heading" ? "heading_open" : "paragraph_open";
  const at = tokens.findIndex((t) => t.type === open && t.map?.[0] === ref.line);
  if (at < 0) return null;
  const content = tokens[at + 1]!.content;
  const text = content.split("\n");
  const prefixes: string[] = [];
  let suffix = "";
  let eol = "";
  for (let k = 0; k < text.length; k++) {
    let raw = lines[ref.line + k];
    if (raw === undefined) return null;
    if (raw.endsWith("\r")) {
      raw = raw.slice(0, -1);
      eol = "\r";
    }
    const part = text[k]!.trimStart();
    if (!part) {
      // A heading with nothing in it yet: its text goes after the hashes.
      const lead = `${raw.trimEnd()} `;
      return ref.kind === "heading" && LEAD.test(lead) && !/#\s+#/.test(lead)
        ? { kind: "heading", line: ref.line, count: 1, first: lead, rest: "", suffix: "", eol, content }
        : null;
    }
    let from = raw.indexOf(part);
    // The first place whose lead is only markers: "- - a" is not found at its own dash.
    while (from >= 0 && !LEAD.test(raw.slice(0, from))) from = raw.indexOf(part, from + 1);
    if (from < 0 || (k > 0 && !/^[\s>]*$/.test(raw.slice(0, from)))) return null;
    const tail = raw.slice(from + part.length);
    if (!TAIL.test(tail) || (k + 1 < text.length && tail)) return null;
    prefixes.push(raw.slice(0, from));
    if (k + 1 === text.length) suffix = ref.kind === "heading" ? tail : "";
  }
  const first = prefixes[0]!;
  // A further line keeps the quote marks and stands under the text of the first.
  const rest = prefixes[1] ?? first.replace(/[^>\s]/g, " ");
  return { kind: ref.kind, line: ref.line, count: text.length, first, rest, suffix, eol, content };
}

const TAGS = new Set(["STRONG", "B", "EM", "I", "S", "DEL", "STRIKE", "CODE", "A", "BR", "IMG", "SPAN", "FONT", "DIV"]);

const escapeText = (s: string): string => s.replace(/[\\`*_[\]<>~]|&(?=#?\w+;)/g, "\\$&");

/** `text` between markers. Markdown takes no space inside them, so one at either end moves out. */
function marked(open: string, text: string): string {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(text)!;
  return m[2] ? m[1] + open + m[2] + open + m[3] : text;
}

function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((r) => r.length));
  const ticks = "`".repeat(longest + 1);
  const pad = /^`|`$|^ .* $/.test(text) ? " " : "";
  return ticks + pad + text + pad + ticks;
}

const target = (href: string, title: string | null): string =>
  (/[\s()<>]/.test(href) ? `<${href.replace(/[<>]/g, "\\$&")}>` : href) + (title ? ` "${title.replace(/"/g, '\\"')}"` : "");

/** How a block writes what Markdown has more than one way to write. */
interface Style {
  strong: string;
  em: string;
  strike: string;
  br: string;
  text: (s: string) => string;
  /** An address that links by itself: written as it is, as any link is, or (to compare two elements) as its text. */
  link: (doc: Document, label: string, href: string) => string | null;
}
/** Every mark escaped and every link spelled out: reads back as what is on the page, whatever stands beside it. */
const FULL: Style = { strong: "**", em: "*", strike: "~~", br: "\\\n", text: escapeText, link: () => null };
const SHOWN: Style = { ...FULL, link: (doc, label, href) => (bareLink(doc, label, href) ? escapeText(label) : null) };

/** The ways to write an edited block, the nearest to its author's first: an edit leaves the rest of the block alone. */
function stylesOf(content: string): Style[] {
  const own: Style = {
    strong: content.includes("__") && !content.includes("**") ? "__" : "**",
    em: /(^|[^\w_])_[^_\s]/.test(content) && !/(^|[^*])\*[^*\s]/.test(content) ? "_" : "*",
    strike: "~~",
    br: / {2}\n/.test(content) && !/\\\n/.test(content) ? "  \n" : "\\\n",
    // A word that was there keeps its escapes, or its lack of them.
    text: (s) => s.replace(/\S+/g, (w) => (content.includes(escapeText(w)) ? escapeText(w) : w)),
    link: (doc, label, href) => (content.includes(`<${label}>`) ? `<${label}>` : bareLink(doc, label, href)),
  };
  const careful = (s: string): string => s.replace(/\S+/g, (w) => (!content.includes(escapeText(w)) && content.includes(w) ? w : escapeText(w)));
  const marks = { strong: "**", em: "*" };
  return [own, { ...own, ...marks }, { ...own, text: careful }, { ...own, ...marks, text: careful }, FULL];
}

/** The address as text, when it links by itself: bare, or in angle brackets. */
function bareLink(doc: Document, label: string, href: string): string | null {
  if (/\s/.test(label) || !/[.:@]/.test(label)) return null;
  return [label, `<${label}>`].find((s) => {
    const el = rendered(doc, s);
    const a = el.firstElementChild;
    return el.childNodes.length === 1 && a?.tagName === "A" && a.getAttribute("href") === href && a.textContent === label;
  }) ?? null;
}

const MARK: Record<string, string> = { STRONG: "STRONG", B: "STRONG", EM: "EM", I: "EM", S: "S", DEL: "S", STRIKE: "S" };

/** A copy with each mark said once: bold in bold is bold, and two bold runs side by side are one ("**a****b**" is
 *  neither). A browser leaves both behind. */
function tidied(el: Element): Element {
  const copy = el.cloneNode(true) as Element;
  const visit = (node: Element, within: string[]): void => {
    for (let child = node.firstChild; child; ) {
      const next: ChildNode | null = child.nextSibling;
      const mark = MARK[child.nodeName];
      if (mark && (within.includes(mark) || !child.textContent)) {
        const first = child.firstChild;
        (child as Element).replaceWith(...child.childNodes);
        child = first ?? next;
        continue;
      }
      if (mark && next && MARK[next.nodeName] === mark) {
        (child as Element).append(...next.childNodes);
        next.remove();
        continue;
      }
      if (child.nodeType === 1) visit(child as Element, mark ? [...within, mark] : within);
      child = child.nextSibling;
    }
  };
  visit(copy, []);
  return copy;
}

function walk(node: Node, style: Style): string {
  let out = "";
  for (const child of node.childNodes) {
    if (child.nodeType === 3) {
      out += style.text((child.nodeValue ?? "").replace(/\u00a0/g, " "));
      continue;
    }
    if (child.nodeType !== 1) continue;
    const el = child as HTMLElement;
    switch (el.tagName) {
      case "STRONG": case "B": out += marked(style.strong, walk(el, style)); break;
      case "EM": case "I": out += marked(style.em, walk(el, style)); break;
      case "S": case "DEL": case "STRIKE": out += marked(style.strike, walk(el, style)); break;
      case "CODE": out += el.textContent ? codeSpan(el.textContent.replace(/\u00a0/g, " ")) : ""; break;
      case "BR": out += style.br; break;
      case "IMG": out += `![${escapeText(el.getAttribute("alt") ?? "")}](${target(el.getAttribute("src") ?? "", el.getAttribute("title"))})`; break;
      case "A": {
        const href = el.getAttribute("href") ?? "";
        const label = walk(el, style);
        const title = el.getAttribute("title");
        out += !label ? "" : (title ? null : style.link(el.ownerDocument, el.textContent ?? "", href)) ?? `[${label}](${target(href, title)})`;
        break;
      }
      // A line of its own, as a browser may type one.
      case "DIV": out += (out && !out.endsWith("\n") ? style.br : "") + walk(el, style); break;
      default: out += walk(el, style);
    }
  }
  return out;
}

/** The element's text with everything Markdown could read escaped: the same for two elements that show the same. */
const canonical = (el: Element): string => walk(tidied(el), SHOWN);

/** Markdown's inline text as an element of `doc`. */
function rendered(doc: Document, content: string): Element {
  // Inert: nothing in it loads or runs before it is compared.
  const el = doc.implementation.createHTMLDocument("").createElement("p");
  el.innerHTML = renderInlineMarkdown(content);
  return el;
}

/** Whether the element on the page is what its source says, in terms this module can write back. Reference links,
 *  comments and anything a plugin drew are not: such a block is edited in the source. */
export function canEdit(el: Element, span: BlockSpan): boolean {
  if (/<!--/.test(span.content)) return false; // the page does not show it, so an edit would lose it
  if ([...el.querySelectorAll("*")].some((n) => !TAGS.has(n.tagName))) return false;
  return canonical(rendered(el.ownerDocument, span.content)) === canonical(el);
}

/** The edited element's text as Markdown, on one line for a heading or a table cell. As it was typed where that reads
 *  back as what is on the page, with the marks escaped where it would not. */
export function inlineMarkdown(el: Element, span: BlockSpan): string {
  const tidy = (s: string): string => {
    // A line with nothing on it would end the paragraph, and a browser leaves a break at the end of what it edits.
    const lines = s.split("\n").map((l) => l.trimStart()).filter((l) => l.replace(/\\$/, "").trim()).join("\n");
    const text = lines.replace(/(?:\s|(?<!\\)\\$)+$/, "");
    return span.kind === "text" ? text : text.replace(/\s*(?<!\\)\\?\n\s*/g, " ").trim();
  };
  const shown = tidy(canonical(el));
  const same = (s: string): boolean => tidy(canonical(rendered(el.ownerDocument, s))) === shown;
  const copy = tidied(el);
  // Markdown has no way to end bold between a full stop and a letter: there the words stay and the mark goes.
  return stylesOf(span.content).map((style) => tidy(walk(copy, style))).find(same) ?? tidy(walk(copy, { ...FULL, strong: "", em: "", strike: "" }));
}

// What would make a line of a paragraph something else: a heading, a quote, a list item, a rule, a fence.
// Also what the page would then not show: raw HTML, and a link's definition.
const STARTS_BLOCK = /^(\s*)(#{1,6}(?=\s|$)|>|[-+*](?=\s|$)|`{3}|~{3}|(?:[-*_]\s*){3,}$|[-=]+\s*$|<(?=[a-z/!?])(?![a-z][a-z0-9+.-]*:)|\[(?=[^\]]+\]:))/i;

/** The source with the block's text replaced, and where the block now is. */
export function replaceBlock(body: string, span: BlockSpan, content: string): { body: string; span: BlockSpan } {
  const lines = body.split("\n");
  if (span.kind === "cell") {
    lines[span.line] = span.first + content.replace(/\\?\|/g, "\\|") + span.suffix;
    return { body: lines.join("\n"), span: { ...span, content } };
  }
  const before = new Set(span.content.split("\n"));
  const text = content.split("\n").map((line) => {
    // A line that was already there is as its author wrote it.
    if (before.has(line)) return line;
    // Hashes at the end of a heading close it.
    if (span.kind === "heading") return line.replace(/(^|\s)(#+)$/, "$1\\$2");
    return line.replace(STARTS_BLOCK, "$1\\$2").replace(/^(\s*\d{1,9})([.)])(?=\s|$)/, "$1\\$2");
  });
  const next = text.map((line, k) => (k ? span.rest : span.first) + line + (k + 1 === text.length ? span.suffix : "") + span.eol);
  lines.splice(span.line, span.count, ...next);
  return { body: lines.join("\n"), span: { ...span, count: next.length, content: text.join("\n") } };
}
