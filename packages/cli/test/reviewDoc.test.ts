// SPDX-License-Identifier: AGPL-3.0-or-later

import { parse, readReviewSrc } from "@inplan/core";
import { describe, expect, it } from "vitest";
import { addComment, AddCommentError } from "../src/commentAdd";
import { buildReviewDoc, ReviewDocError } from "../src/reviewDoc";

const FILE = "/w/reviews/screens.review.html";
const target = { tag: "h2", selector: "section:nth-of-type(1) > h2", text: "Balance", box: { x: 8, y: 120, w: 1264, h: 28 }, vw: 1280, vh: 762 };

describe("buildReviewDoc", () => {
  it("creates a document around the source", () => {
    const { text, created } = buildReviewDoc(FILE, null, { src: "http://localhost:8000/a.html", title: "Screens" });
    expect(created).toBe(true);
    expect(readReviewSrc(parse(text).body)).toBe("http://localhost:8000/a.html");
    expect(text).toContain("<title>Screens</title>");
  });

  it("re-points an existing document and keeps its comments", () => {
    const first = buildReviewDoc(FILE, "", { src: "http://localhost:8000/a.html" }).text;
    const { text: withComment } = addComment(first, { text: "Bigger", author: "Me <m@x.y>", webTarget: target });
    const { text, created } = buildReviewDoc(FILE, withComment, { src: "http://localhost:9000/a.html" });
    expect(created).toBe(false);
    const doc = parse(text);
    expect(readReviewSrc(doc.body)).toBe("http://localhost:9000/a.html");
    expect(doc.comments).toHaveLength(1);
    expect(doc.comments[0]!.target).toEqual(target);
  });

  it("refuses a wrong file name, a non-review file, and an unsafe source", () => {
    expect(() => buildReviewDoc("/w/plan.md", null, { src: "a.html" })).toThrow(ReviewDocError);
    expect(() => buildReviewDoc(FILE, "# a plan\n", { src: "a.html" })).toThrow(/not a review document/);
    expect(() => buildReviewDoc(FILE, null, { src: "javascript:alert(1)" })).toThrow(ReviewDocError);
  });
});

describe("addComment with a web target", () => {
  const doc = buildReviewDoc(FILE, null, { src: "a.html" }).text;

  it("writes a document-level comment that carries the target, no body link", () => {
    const { text, comment } = addComment(doc, { text: "Bigger", author: "Me <m@x.y>", webTarget: target });
    expect(comment.anchor).toBe("doc");
    expect(comment.target).toEqual(target);
    expect(parse(text).body).toBe(parse(doc).body);
  });

  it("rejects a malformed target and a clash with another target kind", () => {
    expect(() => addComment(doc, { text: "x", author: "a", webTarget: { tag: "b" } })).toThrow(AddCommentError);
    expect(() => addComment(doc, { text: "x", author: "a", webTarget: target, doc: true })).toThrow(/mutually exclusive/);
  });

  it("lets a reply to a web comment carry no target", () => {
    const { text, comment } = addComment(doc, { text: "Bigger", author: "Me <m@x.y>", webTarget: target });
    const reply = addComment(text, { text: "Done", author: "Agent <a@b.c>", parentId: comment.id, mayResolve: true });
    expect(parse(reply.text).comments).toHaveLength(2);
  });
});
