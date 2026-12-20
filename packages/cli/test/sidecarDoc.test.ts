// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReviewBody, parse, readSidecarMeta, serialize, sidecarPath, type Comment } from "@inplan/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildReviewDoc, ReviewDocError } from "../src/reviewDoc";
import { defaultReviewFile, ensureSidecarFile, initialSidecarText, isWebSidecarFile, listLegacyReviews, migrateReviews, workspaceRootFor } from "../src/sidecarDoc";

const CREATED = "2026-12-20T09:00:00.000Z";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const comment = (id: string, date: string, extra: Partial<Comment> = {}): Comment => ({ id, anchor: "doc", text: `note ${id}`, author: "Tim <tim@x>", date, resolved: false, ...extra });

let ws: string;
beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), "inplan-sidecar-"));
});
afterEach(() => {
  rmSync(ws, { recursive: true, force: true });
});

const write = (rel: string, text: string) => {
  const abs = join(ws, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
  return abs;
};
const read = (rel: string) => readFileSync(join(ws, rel), "utf8");

describe("workspaceRootFor", () => {
  // The temp folder may itself sit inside a workspace (an AgentPool sandbox keeps /workspace/.ap-plan).
  const outsideAnyWorkspace = () => workspaceRootFor(ws) === ws;

  it("finds the nearest folder with .ap-plan, even past a nearer .git", () => {
    mkdirSync(join(ws, "repo", ".git"), { recursive: true });
    mkdirSync(join(ws, "repo", "src", "deep"), { recursive: true });
    mkdirSync(join(ws, ".ap-plan"));
    expect(workspaceRootFor(join(ws, "repo", "src", "deep"))).toBe(ws);
    writeFileSync(join(ws, "repo", ".ap-plan"), "a file, not the folder");
    expect(workspaceRootFor(join(ws, "repo"))).toBe(ws);
  });

  it("else the nearest folder with .git, else the folder itself", () => {
    if (!outsideAnyWorkspace()) return;
    mkdirSync(join(ws, "repo", ".git"), { recursive: true });
    mkdirSync(join(ws, "repo", "src", "deep"), { recursive: true });
    expect(workspaceRootFor(join(ws, "repo", "src", "deep"))).toBe(join(ws, "repo"));
    expect(workspaceRootFor(join(ws, "other"))).toBe(join(ws, "other"));
  });
});

describe("inplan review --src <url> without a file", () => {
  it("names the URL's sidecar in the workspace", () => {
    mkdirSync(join(ws, ".ap-plan"));
    mkdirSync(join(ws, "app"));
    const url = "http://localhost:5173/settings?tab=2";
    expect(defaultReviewFile(url, join(ws, "app"))).toBe(join(ws, ...sidecarPath({ kind: "url", url })!.split("/")));
    expect(defaultReviewFile(url, ws, "app")).toBe(join(ws, "app", ...sidecarPath({ kind: "url", url })!.split("/")));
  });

  it("needs an http(s) URL", () => {
    expect(() => defaultReviewFile("dist/index.html", ws)).toThrow(ReviewDocError);
    expect(() => defaultReviewFile("javascript:alert(1)", ws)).toThrow(ReviewDocError);
    expect(() => defaultReviewFile("https://", ws)).toThrow(ReviewDocError);
  });

  it("knows a web sidecar's file", () => {
    expect(isWebSidecarFile(join(ws, ".ap-plan", "web", "url_a.com_0123456789ab.inplan.md"))).toBe(true);
    expect(isWebSidecarFile(join(ws, "docs", "url_a.com_0123456789ab.inplan.md"))).toBe(false);
    expect(isWebSidecarFile(join(ws, ".ap-plan", "web", "notes.md.inplan.md"))).toBe(false);
  });
});

describe("buildReviewDoc on a sidecar", () => {
  const file = "/w/.ap-plan/web/url_a.com_0123456789ab.inplan.md";

  it("creates a web page's sidecar, then re-points it keeping comments", () => {
    const made = buildReviewDoc(file, null, { src: "https://a.com/x#top", created: CREATED, opener: "agent" });
    expect(made.created).toBe(true);
    expect(readSidecarMeta(made.text)).toEqual({ source: "https://a.com/x", access: "agent", created: CREATED });
    const withComment = serialize({ ...parse(made.text), comments: [comment("cmt-aaaaaa", CREATED)] });
    const moved = buildReviewDoc(file, withComment, { src: "https://a.com/y" });
    expect(moved.created).toBe(false);
    expect(readSidecarMeta(moved.text)).toMatchObject({ source: "https://a.com/y", access: "agent", created: CREATED });
    expect(parse(moved.text).comments).toHaveLength(1);
    // An empty file (made by `open`) is filled in.
    expect(buildReviewDoc(file, "", { src: "https://a.com/" }).created).toBe(true);
  });

  it("refuses a file source, a script URL, and a file's sidecar", () => {
    expect(() => buildReviewDoc(file, null, { src: "dist/index.html" })).toThrow(/needs an http\(s\) --src/);
    expect(() => buildReviewDoc(file, null, { src: "javascript:alert(1)" })).toThrow(ReviewDocError);
    expect(() => buildReviewDoc("/w/docs/a.docx.inplan.md", null, { src: "https://a.com/" })).toThrow(/a file's comments/);
    expect(() => buildReviewDoc("/w/notes.md", null, { src: "https://a.com/" })).toThrow(/\.review\.html or \.inplan\.md/);
  });

  it("leaves an existing file that isn't a web page's sidecar alone", () => {
    expect(() => buildReviewDoc(file, "# My notes\n", { src: "https://a.com/" })).toThrow(/is not a web page's sidecar/);
  });

  it("refuses a sidecar whose comments are broken", () => {
    const broken = "---\nsource: x\n---\n\n<!--inplan v1\n[{\"id\":\"cmt-aaaaaa\",\"text\":\"span without anchor\",\"author\":\"a\",\"date\":\"2026-01-01T00:00:00Z\",\"resolved\":false}]\n-->\n";
    expect(() => buildReviewDoc(file, broken, { src: "https://a.com/" })).toThrow(/structural problem/);
  });

  it("still makes .review.html documents", () => {
    expect(buildReviewDoc("/w/a.review.html", null, { src: "https://a.com/" }).text).toContain('data-inplan-src="https://a.com/"');
  });
});

describe("inplan open <file>.inplan.md on a new path", () => {
  it("creates a file's sidecar with its workspace path, once", () => {
    mkdirSync(join(ws, ".ap-plan"));
    const file = join(ws, "docs", "report.docx.inplan.md");
    expect(ensureSidecarFile(file, { created: CREATED, opener: "member" })).toBe(true);
    expect(readSidecarMeta(read("docs/report.docx.inplan.md"))).toEqual({ source: "docs/report.docx", access: "shared", created: CREATED });
    writeFileSync(file, "kept");
    expect(ensureSidecarFile(file, { created: CREATED, opener: "agent" })).toBe(false);
    expect(read("docs/report.docx.inplan.md")).toBe("kept");
  });

  it("uses the agent's default access when the agent opens it", () => {
    expect(readSidecarMeta(initialSidecarText(join(ws, "a.md.inplan.md"), { created: CREATED, opener: "agent", root: ws })).access).toBe("agent");
  });

  it("can't make a web page's sidecar without its URL, or one outside the workspace", () => {
    expect(() => initialSidecarText(join(ws, ".ap-plan", "web", "url_a.com_0123456789ab.inplan.md"), { created: CREATED, opener: "agent" })).toThrow(/inplan review --src/);
    expect(() => initialSidecarText(join(ws, "a.md.inplan.md"), { created: CREATED, opener: "agent", root: join(ws, "sub") })).toThrow(ReviewDocError);
  });
});

describe("inplan migrate-reviews", () => {
  const url = "https://a.com/x?y=1";
  const pageReview = (comments: Comment[]) => serialize({ body: createReviewBody({ src: url }), comments });
  const fileKey = (relative: string, version: string) => sha(JSON.stringify([relative, version])).slice(0, 32);

  function seed() {
    write(".ap-plan/reviews/web-a-com-0123456789abcdef.review.html", pageReview([comment("cmt-web001", "2026-12-01T10:00:00.000Z"), comment("cmt-web002", "2026-11-30T10:00:00.000Z")]));
    // Two versions of the same Markdown file: both go to one sidecar.
    for (const [md, id] of [["# v1\n", "cmt-fil001"], ["# v2\n", "cmt-fil002"]] as const) {
      const key = fileKey("docs/notes.md", sha(md));
      write(`.ap-plan/reviews/file-${key}.json`, JSON.stringify({ relative: "docs/notes.md", version: sha(md) }));
      write(`.ap-plan/reviews/file-${key}.md`, serialize({ body: `# [${md.slice(2, 4)}](#${id})`, comments: [{ ...comment(id, "2026-12-03T00:00:00.000Z"), anchor: undefined } as Comment] }));
    }
    const lonely = write(".ap-plan/reviews/nosource.review.html", "<!doctype html>\n<!--inplan v1\n[]\n-->\n");
    utimesSync(lonely, new Date(CREATED), new Date(CREATED));
    write(".ap-plan/reviews/unrelated.txt", "x");
  }

  it("lists the legacy documents in .ap-plan/reviews", () => {
    seed();
    expect(listLegacyReviews(ws)).toHaveLength(4);
    expect(listLegacyReviews(join(ws, "missing"))).toEqual([]);
  });

  it("creates and merges sidecars, reports what it couldn't move, and leaves legacy files alone", () => {
    seed();
    const before = read(".ap-plan/reviews/web-a-com-0123456789abcdef.review.html");
    const results = migrateReviews(ws);
    const webPath = sidecarPath({ kind: "url", url })!;
    expect(results).toEqual([
      { from: expect.stringMatching(/file-[0-9a-f]{32}\.md$/), to: "docs/notes.md.inplan.md", status: expect.stringMatching(/^(created|merged)$/), added: 1 },
      { from: expect.stringMatching(/file-[0-9a-f]{32}\.md$/), to: "docs/notes.md.inplan.md", status: expect.stringMatching(/^(created|merged)$/), added: 1 },
      { from: ".ap-plan/reviews/nosource.review.html", status: "error", message: expect.stringMatching(/no source/) },
      { from: ".ap-plan/reviews/web-a-com-0123456789abcdef.review.html", to: webPath, status: "created", added: 2 },
    ]);
    expect(results.filter((r) => r.to === "docs/notes.md.inplan.md").map((r) => r.status).sort()).toEqual(["created", "merged"]);
    const web = read(webPath);
    expect(readSidecarMeta(web)).toEqual({ source: url, access: "review", created: "2026-11-30T10:00:00.000Z" }); // the earliest comment
    expect(parse(web).comments.map((c) => c.id)).toEqual(["cmt-web001", "cmt-web002"]);
    expect(parse(read("docs/notes.md.inplan.md")).comments.map((c) => [c.id, c.anchor, c.text])).toEqual(
      expect.arrayContaining([["cmt-fil001", "doc", "> v1\n\nnote cmt-fil001"], ["cmt-fil002", "doc", "> v2\n\nnote cmt-fil002"]]),
    );
    expect(read(".ap-plan/reviews/web-a-com-0123456789abcdef.review.html")).toBe(before);
  });

  it("is idempotent", () => {
    seed();
    migrateReviews(ws);
    const web = read(sidecarPath({ kind: "url", url })!);
    const notes = read("docs/notes.md.inplan.md");
    const again = migrateReviews(ws);
    expect(again.filter((r) => r.status !== "error").every((r) => r.status === "unchanged" && r.added === 0)).toBe(true);
    expect(read(sidecarPath({ kind: "url", url })!)).toBe(web);
    expect(read("docs/notes.md.inplan.md")).toBe(notes);
  });

  it("adds a comment made in a legacy document after the first migration", () => {
    seed();
    migrateReviews(ws);
    const legacy = ".ap-plan/reviews/web-a-com-0123456789abcdef.review.html";
    const doc = parse(read(legacy));
    write(legacy, serialize({ ...doc, comments: [...doc.comments, comment("cmt-web003", "2026-12-05T00:00:00.000Z")] }));
    expect(migrateReviews(ws, [legacy])).toEqual([{ from: legacy, to: sidecarPath({ kind: "url", url }), status: "merged", added: 1 }]);
  });

  it("takes named files, absolute or relative, and refuses ones outside the workspace", () => {
    seed();
    const legacy = ".ap-plan/reviews/web-a-com-0123456789abcdef.review.html";
    expect(migrateReviews(ws, [join(ws, legacy)])[0]).toMatchObject({ from: legacy, status: "created" });
    expect(migrateReviews(ws, ["../elsewhere.review.html"])[0]).toMatchObject({ status: "error", message: expect.stringMatching(/outside the workspace/) });
    expect(migrateReviews(ws, ["missing.review.html"])[0]).toMatchObject({ status: "error" });
    expect(existsSync(join(ws, "docs"))).toBe(false); // only what was named
  });
});
