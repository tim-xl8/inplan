// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/markdown";
import { canEdit, inlineMarkdown, locateBlock, replaceBlock, type BlockRef } from "../src/renderedEdit";

/** The rendered page of `body`, with the block that shows `text`. */
function open(body: string, text: string) {
  const page = document.createElement("div");
  page.innerHTML = renderMarkdown(body, undefined, undefined, true);
  const el = [...page.querySelectorAll<HTMLElement>("p[data-line], h1, h2, h3, h4, h5, h6, [data-md=item], td, th")].find((n) => (n.textContent ?? "").trim() === text);
  if (!el) throw new Error(`no block shows ${JSON.stringify(text)} in ${page.innerHTML}`);
  const row = el.closest<HTMLElement>("tr");
  const ref: BlockRef = row
    ? { kind: "cell", line: Number(row.dataset.line), cell: [...row.children].indexOf(el) }
    : { kind: /^H/.test(el.tagName) ? "heading" : "text", line: Number(el.dataset.line) };
  return { el, span: locateBlock(body, ref) };
}

/** The source once the block that shows `text` has been changed to `html`. */
function edit(body: string, text: string, html: string | ((was: string) => string)): string {
  const { el, span } = open(body, text);
  if (!span || !canEdit(el, span)) throw new Error("refused");
  el.innerHTML = typeof html === "string" ? html : html(el.innerHTML);
  return replaceBlock(body, span, inlineMarkdown(el, span)).body;
}

describe("a rendered block, back to its Markdown", () => {
  it("changes the block's own text and nothing else", () => {
    const body = "Setext\n======\n\n*  odd   bullet\n*  second\n\n\n| a|b |\n|--|--|\n|x |  y|\n\nlast  \n";
    expect(edit(body, "second", "2nd")).toBe(body.replace("second", "2nd"));
    expect(edit(body, "Setext", "Title")).toBe(body.replace("Setext", "Title"));
    expect(edit(body, "y", "why")).toBe(body.replace("  y|", "  why|"));
    expect(edit(body, "last", "end")).toBe(body.replace("last  ", "end"));
  });

  it("keeps what stands before the text: quotes, markers, numbers, hashes", () => {
    expect(edit("> - one\n>   two\n", "one\ntwo", "one\nthree")).toBe("> - one\n>   three\n");
    expect(edit("> - one\n", "one", "one<br>two")).toBe("> - one\\\n>   two\n");
    expect(edit("10. ten\n    - deep\n", "deep", "deeper")).toBe("10. ten\n    - deeper\n");
    expect(edit("1. ten\n   - deep\n", "ten", "ten<br>x")).toBe("1. ten\\\n   x\n   - deep\n");
    expect(edit("## Head ##\n", "Head", "Tail")).toBe("## Tail ##\n");
    expect(edit("- - a\n", "a", "b")).toBe("- - b\n");
    expect(edit("###### Six #\n", "Six", "6")).toBe("###### 6 #\n");
    expect(edit("1. one\ntwo\n", "one\ntwo", "one\nthree")).toBe("1. one\nthree\n"); // a line that belongs to the item though it is not indented
    expect(edit("> 1. a\n>\n>    b\n>    c\n", "b\nc", "b<br>x\nc")).toBe("> 1. a\n>\n>    b\\\n>    x\n>    c\n");
    expect(edit("|a|\n|-|\n|x \\| y|\n", "x | y", "x | 日本語 👍")).toBe("|a|\n|-|\n|x \\| 日本語 👍|\n");
  });

  it("writes the marks a reader made, and keeps the ones the author used", () => {
    expect(edit("a word here", "a word here", "a <b>word</b> <i>here</i>")).toBe("a **word** *here*");
    expect(edit("a word", "a word", "a <b>word </b>x")).toBe("a **word** x");
    expect(edit("__a__ and _b_ c", "a and b c", (h) => h.replace(" c", " d"))).toBe("__a__ and _b_ d");
    expect(edit("one  \ntwo c", "onetwo c", (h) => h.replace(" c", " d"))).toBe("one  \ntwo d");
    expect(edit("`a|b` c", "a|b c", (h) => h.replace(" c", " d"))).toBe("`a|b` d");
    expect(edit("see www.example.com and <http://localhost> c", "see www.example.com and http://localhost c", (h) => h.replace(" c", " d"))).toBe("see www.example.com and <http://localhost> d");
  });

  it("keeps a comment's anchor and a link's title", () => {
    const body = 'Ship [the thing](#cmt-ab12) by [Friday](https://x.test/a "due") now';
    expect(edit(body, "Ship the thing by Friday now", (h) => h.replace(" now", " soon"))).toBe(body.replace("now", "soon"));
  });

  it("escapes what would read as Markdown, and only that", () => {
    expect(edit("x", "x", "2 * 3 * 4, a_b_c, 50% [sic]")).toBe("2 * 3 * 4, a_b_c, 50% [sic]");
    expect(edit("x", "x", "use *this*")).toBe("use \\*this\\*");
    expect(edit("x", "x", "# not a heading")).toBe("\\# not a heading");
    expect(edit("x", "x", "1. not a list")).toBe("1\\. not a list");
    expect(edit("x", "x", "a<br>--")).toBe("a\\\n\\--");
    expect(edit("x", "x", "[a]: b")).toBe("\\[a]: b");
    expect(edit("x", "x", "&lt;div&gt; tag")).toBe("\\<div> tag");
    expect(edit("## x", "x", "C #")).toBe("## C \\#");
    expect(edit("|a|\n|-|\n|x|\n", "x", "y | z")).toBe("|a|\n|-|\n|y \\| z|\n");
  });

  it("says a mark once, and drops one Markdown could not end there", () => {
    expect(edit("**a** c", "a c", "<strong>a</strong><b>b</b> c")).toBe("**ab** c");
    expect(edit("**a** c", "a c", "<strong>a <b>b</b></strong> c")).toBe("**a b** c");
    expect(edit("x", "x", "<b>end.</b>next")).toBe("end.next");
  });

  it("keeps Windows line ends", () => {
    expect(edit("# A\r\n\r\none\r\n\r\ntwo\r\n", "one", "one<br>more")).toBe("# A\r\n\r\none\\\r\nmore\r\n\r\ntwo\r\n");
  });

  it("never leaves a blank line inside a paragraph, which would end it", () => {
    expect(edit("x\n\ny", "x", "a<br><br>b<br>")).toBe("a\\\nb\n\ny");
  });

  it("refuses a block it could not write back", () => {
    for (const [body, text] of [
      ["see [the docs][d]\n\n[d]: https://x.test", "see the docs"],
      ["a <!-- note --> b", "a  b"],
    ] as const) {
      const { el, span } = open(body, text);
      expect(span && canEdit(el, span)).toBeFalsy();
    }
  });

  it("changes only the edited block of any document, and shows it as it was left", () => {
    // The same documents every time. The counts at the end only say that the generator still makes blocks to edit.
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const pick = <T,>(a: readonly T[]): T => a[rnd(a.length)]!;
    const word = () => pick(["alpha", "**bold**", "_em_", "`co|de`", "[l](https://x.test)", "[c](#cmt-aa)", "2 * 3", "a_b", "~~no~~", "x < y", "&amp;", "日本語", "👍", "https://a.test/b_c", "\\*esc\\*", "#tag", "1.", "-"]);
    const line = () => Array.from({ length: 1 + rnd(5) }, word).join(" ");
    const typed = ["plain", " tail", "*x*", "# h", "- li", "<br>next", "<b>b</b>", "&lt;i&gt;", "[z]", "|", "`", "_", "&amp;lt;", "a<br>===", "\\"];
    const blocks = [() => line(), () => `${line()}\n${line()}`, () => `## ${line()}`, () => `- ${line()}\n  - ${line()}\n- ${line()}`, () => `> ${line()}\n> ${line()}`, () => `| ${line().replace(/\|/g, "\\|")} | b |\n|--|--|\n| c | ${line().replace(/\|/g, "\\|")} |`, () => `1. ${line()}\n\n   ${line()}`, () => "```\ncode *x*\n```"];
    const UNITS = "p[data-line], h2, [data-md=item], td, th";
    const page = (body: string) => {
      const el = document.createElement("div");
      el.innerHTML = renderMarkdown(body, undefined, undefined, true);
      return el;
    };
    const say = (el: Element) => (el.textContent ?? "").replace(/\s+/g, ""); // a break is a space on a heading's one line
    let edits = 0;
    let refused = 0;
    for (let i = 0; i < 500; i++) {
      const body = Array.from({ length: 1 + rnd(4) }, () => pick(blocks)()).join("\n\n");
      const before = page(body);
      const units = [...before.querySelectorAll<HTMLElement>(UNITS)];
      if (!units.length) continue;
      const n = rnd(units.length);
      const el = units[n]!;
      const row = el.closest<HTMLElement>("tr");
      const ref: BlockRef = row ? { kind: "cell", line: Number(row.dataset.line), cell: [...row.children].indexOf(el) } : { kind: el.tagName === "H2" ? "heading" : "text", line: Number(el.dataset.line) };
      const span = locateBlock(body, ref);
      if (!span || !canEdit(el, span)) {
        refused++;
        continue;
      }
      expect(replaceBlock(body, span, span.content).body).toBe(body);
      el.innerHTML = rnd(2) ? el.innerHTML + pick(typed) : pick(typed) + el.innerHTML;
      const wanted = say(el);
      const next = replaceBlock(body, span, inlineMarkdown(el, span)).body;
      const after = [...page(next).querySelectorAll<HTMLElement>(UNITS)];
      const detail = JSON.stringify({ body, html: el.innerHTML, next });
      expect(after.length, detail).toBe(units.length);
      after.forEach((u, k) => expect(say(u), detail).toBe(k === n ? wanted : say(units[k]!)));
      edits++;
    }
    expect(edits).toBeGreaterThan(300);
    expect(refused).toBeLessThan(edits / 10);
  });
});
