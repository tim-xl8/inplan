// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import {
  checkIntegrity, checkReviewSrc, createReviewBody, isReviewPath, isWebComment, isWebTarget, parse, readReviewSrc,
  ReviewSrcError, serialize, serializeCanonical, setReviewSrc, type Comment, type WebTarget,
} from "../src";

const target: WebTarget = { tag: "button", selector: '[data-testid="pay"]', text: "Pay now", box: { x: 8, y: 203, w: 70, h: 21 }, vw: 1280, vh: 762 };
const base = { author: "Me <m@x.y>", date: "2026-12-10T00:00:00.000Z", resolved: false };
const web: Comment = { id: "cmt-aaaaaa", anchor: "doc", text: "Make this bigger", target, ...base };

describe("web targets", () => {
  it("accepts a complete target and optional fields, and rejects malformed ones", () => {
    expect(isWebTarget(target)).toBe(true);
    // A circled part of an image, a graphic or a video; it can go past an edge.
    expect(isWebTarget({ ...target, part: { x: -0.1, y: 0.9, w: 0.2, h: 0.2 }, on: { selector: "#q2", text: "Q2" }, at: 1.5 })).toBe(true);
    for (const ok of [{ whole: true }, { whole: false }, { at: 0 }, { on: { selector: "#q2", text: "" } }, { part: { x: 0, y: 0, w: 1e-9, h: 1 } }]) expect(isWebTarget({ ...target, ...ok }), JSON.stringify(ok)).toBe(true);
    expect(isWebTarget({ ...target, f: "frame1", url: "http://localhost:8000/a.html", title: "A" })).toBe(true);
    for (const bad of [null, "x", {}, { ...target, tag: "" }, { ...target, selector: "" }, { ...target, box: { x: 1, y: 2, w: 3 } }, { ...target, vw: "1280" }, { ...target, box: { ...target.box, h: NaN } }, { ...target, f: 3 }]) {
      expect(isWebTarget(bad)).toBe(false);
    }
  });

  const square = { x: 0, y: 0, w: 1, h: 1 };
  it.each([
    ["on: null", { on: null }],
    ["on without a selector", { on: { text: "Q2" } }],
    ["on without a text", { on: { selector: "#q2" } }],
    ["on with a selector that is not a string", { on: { selector: 1, text: "" } }],
    ["on with a text that is not a string", { on: { selector: "#q2", text: 2 } }],
    ["on that is not an object", { on: "#q2" }],
    ["a part with no height", { part: { ...square, h: 0 } }],
    ["a part with no width", { part: { ...square, w: 0 } }],
    ["a part with a negative width", { part: { ...square, w: -1 } }],
    ["a part with a negative height", { part: { ...square, h: -0.5 } }],
    ["a part with a member missing", { part: { x: 0, y: 0, w: 1 } }],
    ["a part with a NaN position", { part: { ...square, x: NaN } }],
    ["a part with an infinite position", { part: { ...square, y: Infinity } }],
    ["a part with an infinite width", { part: { ...square, w: Infinity } }],
    ["a part that is null", { part: null }],
    ["a part that is a string", { part: "x" }],
    ["a moment that is NaN", { at: NaN }],
    ["an infinite moment", { at: Infinity }],
    ["a negative moment", { at: -1 }],
    ["a moment that is a string", { at: "1" }],
    ["whole that is a string", { whole: "yes" }],
    ["whole that is a number", { whole: 1 }],
  ])("rejects %s", (_, more) => {
    expect(isWebTarget({ ...target, ...more })).toBe(false);
  });

  it("is a document-level root comment with a target", () => {
    expect(isWebComment(web)).toBe(true);
    expect(isWebComment({ ...web, target: undefined })).toBe(false);
    expect(isWebComment({ ...web, parentId: "cmt-bbbbbb" })).toBe(false);
  });

  it("passes integrity as a doc comment with no body link, and keeps the target through a round trip", () => {
    const doc = { body: createReviewBody({ src: "http://localhost:8000/a.html" }), comments: [web] };
    expect(checkIntegrity(doc).ok).toBe(true);
    const back = parse(serializeCanonical(doc));
    expect(back.comments[0]!.target).toEqual(target);
    expect(back.body).toBe(doc.body);
  });

  it("rejects a malformed target, and a target on a reply or a span comment", () => {
    const codes = (comments: Comment[], body = "x") => checkIntegrity({ body, comments }).errors.map((e) => e.code);
    expect(codes([{ ...web, target: { tag: "b" } as unknown as WebTarget }])).toContain("bad_target");
    // A stored document with a malformed part, a moment before the start or a whole that is not yes or no is refused too.
    for (const more of [{ part: { ...square, w: 0 } }, { at: -3 }, { whole: "yes" }, { on: null }]) {
      expect(codes([{ ...web, target: { ...target, ...more } as unknown as WebTarget }]), JSON.stringify(more)).toContain("bad_target");
    }
    expect(codes([{ ...web, target: { ...target, part: { x: -0.1, y: 0.9, w: 0.2, h: 0.2 }, at: 1.5, whole: false } }])).toEqual([]);
    expect(codes([web, { ...base, id: "cmt-bbbbbb", parentId: "cmt-aaaaaa", text: "r", target }])).toContain("bad_target");
    expect(codes([{ ...base, id: "cmt-cccccc", text: "s", target }], "[x](#cmt-cccccc)")).toContain("bad_target");
    // A reply is refused on its own: anchor "doc" does not make a reply's target acceptable.
    expect(codes([web, { ...base, id: "cmt-dddddd", parentId: "cmt-aaaaaa", anchor: "doc", text: "r", target }])).toContain("bad_target");
  });
});

describe("review documents", () => {
  it("recognizes the file name", () => {
    expect(isReviewPath("/w/reviews/screens.review.html")).toBe(true);
    expect(isReviewPath("/w/plan.md")).toBe(false);
    expect(isReviewPath("a.html")).toBe(false);
  });

  it("writes a wrapper page whose source reads back, with attribute escaping", () => {
    const src = 'http://localhost:8000/a.html?x=1&y="2"';
    const body = createReviewBody({ src, title: "A <b>" });
    expect(body).toContain("<!doctype html>");
    expect(body).toContain("<title>A &lt;b&gt;</title>");
    expect(readReviewSrc(body)).toBe(src);
  });

  it("preserves literal HTML entities in the source on create and re-point", () => {
    const src = "artifacts/a&amp;b.html";
    const body = createReviewBody({ src });
    expect(body).toContain('data-inplan-src="artifacts/a&amp;amp;b.html" src="artifacts/a&amp;amp;b.html"');
    expect(readReviewSrc(body)).toBe(src);

    const nextSrc = "artifacts/a&quot;b.html";
    const next = setReviewSrc(body, nextSrc);
    expect(next).toContain('data-inplan-src="artifacts/a&amp;quot;b.html" src="artifacts/a&amp;quot;b.html"');
    expect(readReviewSrc(next)).toBe(nextSrc);
  });

  it("re-points the source without touching the rest", () => {
    const body = createReviewBody({ src: "http://localhost:8000/a.html" });
    const next = setReviewSrc(body, "http://localhost:9000/a.html");
    expect(readReviewSrc(next)).toBe("http://localhost:9000/a.html");
    expect(next.match(/localhost:9000/g)).toHaveLength(2); // the data attribute and the src
    expect(next).toContain("<title>a.html</title>"); // the title is the document's own and is not rewritten
    expect(() => setReviewSrc("<p>no iframe</p>", "http://x")).toThrow(ReviewSrcError);
  });

  it("preserves dollar sequences when re-pointing both iframe attributes", () => {
    const src = "https://example.test/a$1b.html?x=$&y=$'&z=$`";
    const next = setReviewSrc(createReviewBody({ src: "old.html" }), src);
    expect(readReviewSrc(next)).toBe(src);
    expect(next.match(/<iframe[^>]*\ssrc="([^"]*)"/)?.[1]).toBe(createReviewBody({ src }).match(/<iframe[^>]*\ssrc="([^"]*)"/)?.[1]);
  });

  it("refuses sources that can run script or read other things", () => {
    for (const bad of ["javascript:alert(1)", "data:text/html,<script>1</script>", "file:///etc/passwd", "ftp://x", "", " JavaScript:alert(1)", "\tjavascript:alert(1)", "java\tscript:alert(1)", "java\nscript:alert(1)", "VBScript:msgbox(1)", "//evil.test/x", "\\\\evil.test\\x", "a\u007fb.html", "java\u007fscript:alert(1)", "ab:c/d.html", "Data:text/html,x"]) {
      expect(() => checkReviewSrc(bad)).toThrow(ReviewSrcError);
    }
    for (const ok of ["http://localhost:3000/", "https://example.com/a", "artifacts/screens.html", "/workspace/a.html", "C:\\a\\b.html", "C:/a.html", "HTTP://X.test/", "HTTPS://x.test/a", "a:b/c.html" /* one letter = a drive, not a scheme */]) {
      expect(checkReviewSrc(ok)).toBe(ok);
    }
  });

  it("survives serialize/parse with comments, as an HTML file", () => {
    const text = serialize({ body: createReviewBody({ src: "a.html" }), comments: [web] });
    expect(text.trimEnd().endsWith("-->")).toBe(true);
    expect(text.indexOf("</html>")).toBeLessThan(text.indexOf("<!--inplan"));
    expect(parse(text).comments).toHaveLength(1);
  });
});
