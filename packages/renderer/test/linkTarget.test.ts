// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, it } from "vitest";
import { linkTarget } from "../src/RenderedMarkdown";

// What a typed address links to. null: nothing a document should carry, as it could run or read something.
it.each([
  ["example.com/a", "https://example.com/a"],
  [" https://x.test ", "https://x.test"],
  ["host.com:8080/x", "https://host.com:8080/x"],
  ["localhost:3000", "http://localhost:3000"],
  ["x.com", "https://x.com"],
  ["a@b.co", "mailto:a@b.co"],
  ["mailto:a@b.co", "mailto:a@b.co"],
  ["tel:+123", "tel:+123"],
  ["x.pdf", "x.pdf"],
  ["other.md", "other.md"],
  ["./docs/a.md#x", "./docs/a.md#x"],
  ["#frag", "#frag"],
  ["/abs/path", "/abs/path"],
  ["a@b", "a@b"], // no domain: a file's name
  ["two words.md", "two words.md"],
  ["", null],
  ["   ", null],
  ["javascript:alert(1)", null],
  [" JavaScript:alert(1)", null],
  ["java\tscript:alert(1)", null],
  ["\u0001javascript:alert(1)", null],
  ["data:text/html,x", null],
  ["vbscript:x", null],
  ["file:///etc/passwd", null],
])("%j links to %j", (typed, href) => {
  expect(linkTarget(typed)).toBe(href);
});
