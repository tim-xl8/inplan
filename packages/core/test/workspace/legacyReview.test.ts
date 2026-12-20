// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  checkIntegrity,
  createReviewBody,
  legacyReviewKind,
  legacyReviewMetaPath,
  LegacyReviewError,
  mergeSidecar,
  migrateLegacyReview,
  parse,
  readSidecarMeta,
  serialize,
  sidecarPath,
  type Comment,
} from "@inplan/core";

const CREATED = "2026-12-20T09:00:00.000Z";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const target = { tag: "h2", selector: "main > h2", text: "Balance", box: { x: 8, y: 120, w: 1264, h: 28 }, vw: 1280, vh: 762, url: "https://a.com/x?y=1" };

const webComments: Comment[] = [
  { id: "cmt-web001", anchor: "doc", text: "Make this bigger", author: "Tim <tim@x>", date: "2026-12-01T10:00:00.000Z", resolved: false, target },
  { id: "cmt-web002", parentId: "cmt-web001", text: "Done", author: "Opus 5.5 <claude@inplan.ai>", date: "2026-12-01T10:05:00.000Z", resolved: false, may_resolve: true },
  { id: "cmt-web003", anchor: "doc", text: "Whole page note", author: "Tim <tim@x>", date: "2026-12-01T09:00:00.000Z", resolved: true, agent: false },
];

/** AgentPool's ensurePageReview wrapper (services/onboard/inplan-store.js), with comments. */
function agentPoolPageReview(src: string, comments: Comment[]): string {
  return `<!doctype html>\n<html lang="en"><meta charset="utf-8"><title>a.com</title>\n<style>html,body{margin:0;height:100%}iframe{border:0;width:100%;height:100%;display:block}</style>\n<iframe data-inplan-src="${src.replace(/&/g, "&amp;")}" src="${src.replace(/&/g, "&amp;")}" title="a.com"></iframe>\n</html>\n\n<!--inplan v1\n${JSON.stringify(comments, null, 2)}\n-->\n`;
}

function fileReview(relative: string, markdown: string | null) {
  const version = markdown === null ? "" : sha(markdown);
  const key = sha(JSON.stringify([relative, version])).slice(0, 32);
  return { name: `.ap-plan/reviews/file-${key}${markdown === null ? ".review.html" : ".md"}`, meta: JSON.stringify({ relative, version }), key };
}

describe("legacy review kinds", () => {
  it("tells file reviews from page reviews by name", () => {
    expect(legacyReviewKind(".ap-plan/reviews/file-0123456789abcdef0123456789abcdef.md")).toBe("file");
    expect(legacyReviewKind(".ap-plan/reviews/file-0123456789abcdef0123456789abcdef.review.html")).toBe("file");
    expect(legacyReviewKind(".ap-plan/reviews/web-a-com-0123456789abcdef.review.html")).toBe("page");
    expect(legacyReviewKind("screens.REVIEW.html")).toBe("page");
    expect(legacyReviewKind(".ap-plan/reviews/file-0123.md")).toBeNull();
    expect(legacyReviewKind(".ap-plan/reviews/file-0123456789abcdef0123456789abcdef.json")).toBeNull();
    expect(legacyReviewKind("plan.md")).toBeNull();
    expect(legacyReviewMetaPath(".ap-plan/reviews/file-0123456789abcdef0123456789abcdef.md")).toBe(".ap-plan/reviews/file-0123456789abcdef0123456789abcdef.json");
    expect(legacyReviewMetaPath("file-0123456789abcdef0123456789abcdef.md")).toBe("file-0123456789abcdef0123456789abcdef.json");
    expect(legacyReviewMetaPath("x.review.html")).toBeNull();
  });
});

describe("migrateLegacyReview: page reviews", () => {
  it("moves a web page review to the URL's sidecar with every comment intact", () => {
    const src = "https://a.com/x?y=1&z=2";
    const path = ".ap-plan/reviews/web-a-com-0123456789abcdef.review.html";
    const out = migrateLegacyReview({ path, text: agentPoolPageReview(src, webComments), created: CREATED });
    expect(out.location).toEqual({ kind: "url", url: src });
    expect(out.path).toBe(sidecarPath({ kind: "url", url: src }));
    expect(readSidecarMeta(out.text)).toEqual({ source: src, access: "review", created: CREATED });
    expect(out.text).toContain(`migrated-from: ${path}`);
    expect(parse(out.text).comments).toEqual(webComments);
    expect(checkIntegrity(parse(out.text)).ok).toBe(true);
  });

  it("reads the wrapper the CLI writes, and resolves a file source against the review's folder", () => {
    const text = serialize({ body: createReviewBody({ src: "../../site/index.html" }), comments: webComments });
    const out = migrateLegacyReview({ path: ".ap-plan/reviews/screens.review.html", text, created: CREATED, access: "shared" });
    expect(out.location).toEqual({ kind: "file", path: "site/index.html" });
    expect(out.path).toBe("site/index.html.inplan.md");
    expect(readSidecarMeta(out.text)).toMatchObject({ source: "site/index.html", access: "shared" });
    expect(parse(out.text).comments).toEqual(webComments);
  });

  it("maps an absolute source inside the workspace root", () => {
    const text = serialize({ body: createReviewBody({ src: "/workspace/out/a.html" }), comments: [] });
    expect(migrateLegacyReview({ path: "a.review.html", text, created: CREATED, root: "/workspace/" }).path).toBe("out/a.html.inplan.md");
    expect(() => migrateLegacyReview({ path: "a.review.html", text, created: CREATED, root: "/other" })).toThrow(/outside the workspace/);
    expect(() => migrateLegacyReview({ path: "a.review.html", text, created: CREATED })).toThrow(LegacyReviewError);
  });

  it("refuses what it cannot map", () => {
    const bad = (src: string) => serialize({ body: `<iframe data-inplan-src="${src}"></iframe>`, comments: [] });
    expect(() => migrateLegacyReview({ path: ".ap-plan/reviews/a.review.html", text: bad("../../../up.html"), created: CREATED })).toThrow(/leaves the workspace/);
    expect(() => migrateLegacyReview({ path: "a.review.html", text: bad("ftp://a.com/x"), created: CREATED })).toThrow(/unsupported review source/);
    expect(() => migrateLegacyReview({ path: "a.review.html", text: bad(""), created: CREATED })).toThrow(/no source/);
    expect(() => migrateLegacyReview({ path: "a.review.html", text: "<html></html>", created: CREATED })).toThrow(/no source/);
    expect(() => migrateLegacyReview({ path: "a.review.html", text: "<!--inplan v1\n{oops\n-->", created: CREATED })).toThrow(LegacyReviewError);
    expect(() => migrateLegacyReview({ path: "notes.md", text: "", created: CREATED })).toThrow(/not a legacy review/);
    expect(() => migrateLegacyReview({ path: "a.review.html", text: bad("plan.md"), created: CREATED })).toThrow(/no sidecar/);
  });
});

describe("migrateLegacyReview: file reviews", () => {
  const markdown = "# Notes\n\nThe plan should use Postgres.\n";
  const body = "# Notes\n\nThe plan should [use **Postgres**](#cmt-span01).\n\nAnd [two\nlines](#cmt-span02) here.";
  const comments: Comment[] = [
    { id: "cmt-span01", text: "Why not SQLite?", author: "Tim <tim@x>", date: "2026-12-02T10:00:00.000Z", resolved: false },
    { id: "cmt-rep001", parentId: "cmt-span01", text: "Scale.", author: "Opus 5.5 <claude@inplan.ai>", date: "2026-12-02T10:01:00.000Z", resolved: false },
    { id: "cmt-span02", text: "Typo?", author: "Tim <tim@x>", date: "2026-12-02T10:02:00.000Z", resolved: true },
    { id: "cmt-doc001", anchor: "doc", text: "Overall fine", author: "Tim <tim@x>", date: "2026-12-02T10:03:00.000Z", resolved: false },
  ];

  it("moves a Markdown file review beside the file, keeping every thread and quoting each span", () => {
    const { name, meta } = fileReview("docs/notes.md", markdown);
    const out = migrateLegacyReview({ path: name, text: serialize({ body, comments }), meta, created: CREATED });
    expect(out.path).toBe("docs/notes.md.inplan.md");
    expect(out.location).toEqual({ kind: "file", path: "docs/notes.md" });
    expect(readSidecarMeta(out.text)).toEqual({ source: "docs/notes.md", access: "review", created: CREATED });
    const got = parse(out.text).comments;
    expect(got.map((c) => c.id)).toEqual(comments.map((c) => c.id));
    expect(got[0]).toEqual({ ...comments[0], anchor: "doc", text: "> use **Postgres**\n\nWhy not SQLite?" });
    expect(got[1]).toEqual(comments[1]);
    expect(got[2]).toEqual({ ...comments[2], anchor: "doc", text: "> two\n> lines\n\nTypo?" });
    expect(got[3]).toEqual(comments[3]);
    expect(checkIntegrity(parse(out.text)).ok).toBe(true);
  });

  it("keeps a span comment whose anchor is gone as a document comment", () => {
    const { name, meta } = fileReview("a.md", markdown);
    const out = migrateLegacyReview({ path: name, text: serialize({ body: "# Notes", comments: [comments[2]!] }), meta, created: CREATED });
    expect(parse(out.text).comments).toEqual([{ ...comments[2], anchor: "doc" }]);
  });

  it("moves a comments-only file review (other formats)", () => {
    const { name, meta } = fileReview("decks/q4.pptx", null);
    const text = `<!doctype html>\n<!--inplan v1\n${JSON.stringify([comments[3]])}\n-->\n`;
    const out = migrateLegacyReview({ path: name, text, meta, created: CREATED });
    expect(out.path).toBe("decks/q4.pptx.inplan.md");
    expect(parse(out.text).comments).toEqual([comments[3]]);
  });

  it("needs matching metadata", () => {
    const { name, meta } = fileReview("a.md", markdown);
    const text = serialize({ body, comments });
    expect(() => migrateLegacyReview({ path: name, text, created: CREATED })).toThrow(/metadata .* is missing/);
    expect(() => migrateLegacyReview({ path: name, text, meta: "{", created: CREATED })).toThrow(/not JSON/);
    expect(() => migrateLegacyReview({ path: name, text, meta: "null", created: CREATED })).toThrow(/no file path/);
    expect(() => migrateLegacyReview({ path: name, text, meta: JSON.stringify({ relative: "b.md", version: sha(markdown) }), created: CREATED })).toThrow(/does not match/);
    expect(migrateLegacyReview({ path: name, text, meta, created: CREATED }).path).toBe("a.md.inplan.md");
  });

  it("refuses metadata pointing outside the workspace", () => {
    const relative = "../etc/passwd";
    const { name, meta } = fileReview(relative, null);
    expect(() => migrateLegacyReview({ path: name, text: "<!--inplan v1\n[]\n-->", meta, created: CREATED })).toThrow(LegacyReviewError);
  });
});

describe("mergeSidecar", () => {
  const src = "https://a.com/";
  const first = migrateLegacyReview({ path: "a.review.html", text: agentPoolPageReview(src, webComments.slice(0, 2)), created: CREATED });
  const second = migrateLegacyReview({ path: "b.review.html", text: agentPoolPageReview(src, webComments), created: "2027-01-01T00:00:00.000Z" });

  it("adds only the comments the sidecar lacks, keeping its front matter", () => {
    const merged = mergeSidecar(first.text, second.text);
    expect(merged.added).toBe(1);
    expect(parse(merged.text).comments).toEqual(webComments);
    expect(readSidecarMeta(merged.text).created).toBe(CREATED);
    expect(merged.text).toContain("migrated-from: a.review.html");
  });

  it("is idempotent: merging again changes nothing, byte for byte", () => {
    const once = mergeSidecar(first.text, second.text).text;
    expect(mergeSidecar(once, second.text)).toEqual({ text: once, added: 0 });
    expect(mergeSidecar(once, first.text)).toEqual({ text: once, added: 0 });
  });

  it("migrating the same legacy document twice gives the same text", () => {
    const again = migrateLegacyReview({ path: "a.review.html", text: agentPoolPageReview(src, webComments.slice(0, 2)), created: CREATED });
    expect(again).toEqual(first);
  });
});
