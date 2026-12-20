// SPDX-License-Identifier: AGPL-3.0-or-later

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, readReviewSrc, readSidecarMeta, serialize, sidecarPath } from "@inplan/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addComment, AddCommentError } from "../src/commentAdd";
import { buildReviewDoc, ReviewDocError } from "../src/reviewDoc";

const FILE = "/w/reviews/screens.review.html";
const target = { tag: "h2", selector: "section:nth-of-type(1) > h2", text: "Balance", box: { x: 8, y: 120, w: 1264, h: 28 }, vw: 1280, vh: 762 };

describe("inplan review (built CLI)", () => {
  const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
  const src = "https://example.test/preview.html";
  let home: string;

  beforeAll(() => {
    if (!existsSync(cli)) throw new Error(`${cli} is missing — run \`npm run build -w @inplan/cli\` first`);
  });
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "inplan-review-cli-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function run(...args: string[]) {
    return spawnSync(process.execPath, [cli, ...args], {
      cwd: home,
      env: { ...process.env, INPLAN_HOME: home, INPLAN_SIDECAR_DIR: join(home, "sidecars"), CI: "1" },
      encoding: "utf8",
      timeout: 15_000,
    });
  }

  it("creates missing parent directories and re-points the review without losing its title or comments", () => {
    const file = join(home, "nested", "reviews", "screens.review.html");
    const created = run("review", file, "--src", src, "--title", "Screens & notes");
    expect(created.status, created.error?.message ?? created.stderr).toBe(0);
    expect(JSON.parse(created.stdout)).toMatchObject({ status: "created", file, src });
    const initial = parse(readFileSync(file, "utf8"));
    expect(readReviewSrc(initial.body)).toBe(src);
    expect(initial.body).toContain("<title>Screens &amp; notes</title>");
    expect(initial.comments).toEqual([]);

    const commented = run("comment", file, "--web-target", JSON.stringify(target), "--text", "Make this larger.");
    expect(commented.status, commented.error?.message ?? commented.stderr).toBe(0);
    const beforeUpdate = parse(readFileSync(file, "utf8"));
    expect(beforeUpdate.comments).toMatchObject([{ anchor: "doc", text: "Make this larger.", target }]);

    const nextSrc = "https://example.test/updated.html";
    const updated = run("review", file, "--src", nextSrc);
    expect(updated.status, updated.error?.message ?? updated.stderr).toBe(0);
    expect(JSON.parse(updated.stdout)).toMatchObject({ status: "updated", file, src: nextSrc });
    const final = parse(readFileSync(file, "utf8"));
    expect(readReviewSrc(final.body)).toBe(nextSrc);
    expect(final.body).toContain(` src="${nextSrc}"`);
    expect(final.body).toContain("<title>Screens &amp; notes</title>");
    expect(final.comments).toEqual(beforeUpdate.comments);
  });

  it("puts a page's comments in its .ap-plan/web sidecar when no file is named, and keeps them on re-point", () => {
    mkdirSync(join(home, ".ap-plan"));
    const created = run("review", "--src", src);
    expect(created.status, created.error?.message ?? created.stderr).toBe(0);
    const file = join(home, ...sidecarPath({ kind: "url", url: src })!.split("/"));
    expect(JSON.parse(created.stdout)).toMatchObject({ status: "created", file, src });
    expect(readSidecarMeta(readFileSync(file, "utf8"))).toMatchObject({ source: src, access: "agent" });

    const commented = run("comment", file, "--web-target", JSON.stringify(target), "--text", "Make this larger.");
    expect(commented.status, commented.error?.message ?? commented.stderr).toBe(0);
    const again = run("review", file, "--src", "https://example.test/preview.html?v=2");
    expect(again.status, again.error?.message ?? again.stderr).toBe(0);
    const doc = readFileSync(file, "utf8");
    expect(readSidecarMeta(doc).source).toBe("https://example.test/preview.html?v=2");
    expect(parse(doc).comments).toMatchObject([{ anchor: "doc", text: "Make this larger.", target }]);
  });

  it("won't open a web page's sidecar that doesn't exist, since its URL is unknown", () => {
    const file = join(home, ".ap-plan", "web", "url_a.com_0123456789ab.inplan.md");
    const r = run("open", file);
    expect(r.status).toBe(64);
    expect(r.stderr).toContain("inplan review --src");
    expect(existsSync(file)).toBe(false);
  });

  it("requires --src before creating any parent directories", () => {
    const dir = join(home, "nested");
    const r = run("review", join(dir, "screens.review.html"));
    expect(r.status).toBe(64);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/usage: inplan review .*--src/);
    expect(existsSync(dir)).toBe(false);
  });

  it("rejects an output name without the .review.html suffix", () => {
    const file = join(home, "screens.html");
    const r = run("review", file, "--src", src);
    expect(r.status).toBe(64);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("file name must end in .review.html");
    expect(existsSync(file)).toBe(false);
  });

  it("leaves an existing non-review file untouched even if its suffix is valid", () => {
    const file = join(home, "screens.review.html");
    const original = "<!doctype html>\n<title>Existing page</title>\n";
    writeFileSync(file, original);
    const r = run("review", file, "--src", src);
    expect(r.status).toBe(64);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("exists but is not a review document");
    expect(readFileSync(file, "utf8")).toBe(original);
  });

  it("refuses to re-point an existing review to an unsafe source, leaving the file as it was", () => {
    const file = join(home, "screens.review.html");
    expect(run("review", file, "--src", src).status).toBe(0);
    const original = readFileSync(file, "utf8");
    const r = run("review", file, "--src", "data:text/html,x");
    expect(r.status).toBe(64);
    expect(r.stdout).toBe("");
    expect(readFileSync(file, "utf8")).toBe(original);
  });

  it("refuses to re-point a review that already has a structural problem, leaving the file as it was", () => {
    const file = join(home, "broken.review.html");
    expect(run("review", file, "--src", src).status).toBe(0);
    expect(run("comment", file, "--web-target", JSON.stringify(target), "--text", "Bigger").status).toBe(0);
    const parsed = parse(readFileSync(file, "utf8"));
    // A reply whose parent is missing: the kind of damage a hand edit leaves behind.
    writeFileSync(file, serialize({ ...parsed, comments: [{ ...parsed.comments[0]!, parentId: "cmt-zzzzzz" }] }));
    const original = readFileSync(file, "utf8");
    const r = run("review", file, "--src", "http://localhost:9000/b.html");
    expect(r.status).toBe(64);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/structural problem/);
    expect(readFileSync(file, "utf8")).toBe(original);
  });

  it("rejects malformed --web-target JSON without changing the review", () => {
    const file = join(home, "screens.review.html");
    const original = buildReviewDoc(file, null, { src }).text;
    writeFileSync(file, original);
    const r = run("comment", file, "--web-target", "{bad", "--text", "Make this larger.");
    expect(r.status).toBe(64);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("--web-target must be valid JSON");
    expect(readFileSync(file, "utf8")).toBe(original);
  });
});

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

  it("refuses to re-point an existing document to an unsafe source", () => {
    const existing = buildReviewDoc(FILE, null, { src: "http://localhost:8000/a.html" }).text;
    for (const src of ["data:text/html,x", "javascript:alert(1)", "//evil.test/x"]) {
      expect(() => buildReviewDoc(FILE, existing, { src })).toThrow(ReviewDocError);
    }
  });

  it("refuses to re-point a document that already has a structural problem", () => {
    const first = buildReviewDoc(FILE, null, { src: "a.html" }).text;
    const { text: withComment } = addComment(first, { text: "Bigger", author: "Me <m@x.y>", webTarget: target });
    const parsed = parse(withComment);
    // A reply whose parent is missing: the kind of damage a hand edit leaves behind.
    const broken = serialize({ ...parsed, comments: [{ ...parsed.comments[0]!, parentId: "cmt-zzzzzz" }] });
    expect(() => buildReviewDoc(FILE, broken, { src: "b.html" })).toThrow(ReviewDocError);
    expect(() => buildReviewDoc(FILE, broken, { src: "b.html" })).toThrow(/structural problem/);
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
