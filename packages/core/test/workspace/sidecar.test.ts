// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createSidecar,
  isReviewPath,
  parse,
  parseAccess,
  readReviewSource,
  readSidecarMeta,
  serialize,
  setFrontMatterField,
  setSidecarAccess,
  setSidecarSource,
  sha256Hex,
  sidecarNaming,
  sidecarPath,
  sidecarResource,
  sidecarUrl,
  SidecarPathError,
  WEB_SIDECAR_HOST_MAX,
} from "@inplan/core";

const nodeSha = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const hash12 = (url: string) => nodeSha(url).slice(0, 12);
const CREATED = "2026-12-20T09:00:00.000Z";

describe("sha256Hex", () => {
  it("matches node:crypto on the standard vectors and across block boundaries", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    for (const n of [1, 55, 56, 63, 64, 65, 119, 120, 1000]) expect(sha256Hex("x".repeat(n))).toBe(nodeSha("x".repeat(n)));
  });

  it("hashes strings as UTF-8, and bytes as given", () => {
    expect(sha256Hex("한국어 ü 😀")).toBe(nodeSha("한국어 ü 😀"));
    const bytes = new Uint8Array([0, 1, 2, 255]);
    expect(sha256Hex(bytes)).toBe(nodeSha(bytes));
  });
});

describe("sidecarPath: files", () => {
  it("puts a file's sidecar beside it", () => {
    expect(sidecarPath({ kind: "file", path: "docs/report.docx" })).toBe("docs/report.docx.inplan.md");
    expect(sidecarPath({ kind: "file", path: "a.png" })).toBe("a.png.inplan.md");
    expect(sidecarPath({ kind: "file", path: "dir with space/ü.md" })).toBe("dir with space/ü.md.inplan.md");
  });

  it("has none for plan.md, a new tab, or a file that is itself a sidecar", () => {
    expect(sidecarPath({ kind: "plan" })).toBeNull();
    expect(sidecarPath({ kind: "new" })).toBeNull();
    expect(sidecarPath({ kind: "file", path: "plan.md" })).toBeNull();
    expect(sidecarPath({ kind: "file", path: "docs/report.docx.inplan.md" })).toBeNull();
    expect(sidecarPath({ kind: "file", path: "x.INPLAN.MD" })).toBeNull();
  });

  it.each([
    ["", "empty"],
    ["../secret", ".."],
    ["docs/../../etc/passwd", ".."],
    ["docs/..", ".."],
    ["/etc/passwd", "absolute"],
    ["C:/Users/x", "drive"],
    ["c:x", "drive"],
    ["docs\\report.docx", "backslash"],
    ["..\\x", "backslash"],
    ["./a.md", "dot"],
    ["a//b.md", "empty segment"],
    ["a/", "trailing slash"],
    ["a\u0000b", "control"],
    ["a\nb", "control"],
  ])("rejects %j (%s)", (path) => {
    expect(() => sidecarPath({ kind: "file", path })).toThrow(SidecarPathError);
  });

  it("rejects a path escaping the workspace even when it names a sidecar", () => {
    expect(() => sidecarPath({ kind: "file", path: "../x.inplan.md" })).toThrow(SidecarPathError);
  });

  it("rejects a name too long to take the suffix", () => {
    expect(() => sidecarPath({ kind: "file", path: `d/${"a".repeat(246)}` })).toThrow(/too long/);
    expect(sidecarPath({ kind: "file", path: `d/${"a".repeat(245)}` })).toBe(`d/${"a".repeat(245)}.inplan.md`);
  });

  it("is the SidecarNaming the contract asks for", () => {
    expect(sidecarNaming.sidecarPath({ kind: "file", path: "a.txt" })).toBe("a.txt.inplan.md");
  });
});

describe("sidecarPath: web pages", () => {
  it("names the contract's example", () => {
    const url = "https://a.com/x?y=1";
    expect(sidecarPath({ kind: "url", url })).toBe(`.ap-plan/web/url_a.com_${hash12(url)}.inplan.md`);
  });

  it("lower-cases the host and keeps a non-default port as host_port", () => {
    expect(sidecarPath({ kind: "url", url: "HTTP://Example.COM:8080/a" })).toBe(`.ap-plan/web/url_example.com_8080_${hash12("http://example.com:8080/a")}.inplan.md`);
    // A default port is no port.
    expect(sidecarPath({ kind: "url", url: "https://a.com:443/" })).toBe(sidecarPath({ kind: "url", url: "https://a.com/" }));
    expect(sidecarPath({ kind: "url", url: "http://localhost:5173/" })).toMatch(/^\.ap-plan\/web\/url_localhost_5173_[0-9a-f]{12}\.inplan\.md$/);
  });

  it("uses the punycode form of an IDN host, and only [a-z0-9.-] otherwise", () => {
    expect(sidecarPath({ kind: "url", url: "https://bücher.example/" })).toMatch(/^\.ap-plan\/web\/url_xn--bcher-kva\.example_[0-9a-f]{12}\.inplan\.md$/);
    expect(sidecarPath({ kind: "url", url: "https://한국.kr/" })).toMatch(/^\.ap-plan\/web\/url_xn--[a-z0-9-]+\.kr_[0-9a-f]{12}\.inplan\.md$/);
    expect(sidecarPath({ kind: "url", url: "http://[::1]:3000/" })).toMatch(/^\.ap-plan\/web\/url__1_3000_[0-9a-f]{12}\.inplan\.md$/);
    expect(sidecarPath({ kind: "url", url: "http://127.0.0.1/" })).toMatch(/^\.ap-plan\/web\/url_127\.0\.0\.1_[0-9a-f]{12}\.inplan\.md$/);
  });

  it("keeps the query but not the fragment or credentials in what it hashes", () => {
    const a = sidecarPath({ kind: "url", url: "https://a.com/p?q=1" });
    expect(sidecarPath({ kind: "url", url: "https://a.com/p?q=2" })).not.toBe(a);
    expect(sidecarPath({ kind: "url", url: "https://a.com/p?q=1#section" })).toBe(a);
    expect(sidecarPath({ kind: "url", url: "https://user:pw@a.com/p?q=1" })).toBe(a);
    expect(sidecarUrl("https://user:pw@A.com/p?q=1#s")).toBe("https://a.com/p?q=1");
  });

  it("normalizes the URL before hashing it", () => {
    expect(sidecarPath({ kind: "url", url: "https://A.com" })).toBe(sidecarPath({ kind: "url", url: "https://a.com/" }));
    expect(sidecarPath({ kind: "url", url: "  https://a.com/x  " })).toBe(sidecarPath({ kind: "url", url: "https://a.com/x" }));
  });

  it("stays well under the 255-byte name limit for long URLs and hosts", () => {
    const label = "a".repeat(63);
    const host = [label, label, label, "com"].join(".");
    const path = sidecarPath({ kind: "url", url: `https://${host}:65535/${"p/".repeat(2000)}?${"q=1&".repeat(500)}` })!;
    const name = path.split("/").pop()!;
    expect(new TextEncoder().encode(name).length).toBeLessThan(160);
    expect(name).toBe(`url_${host.slice(0, WEB_SIDECAR_HOST_MAX)}_65535_${name.slice(-22, -10)}.inplan.md`);
    expect(name.slice(-22, -10)).toMatch(/^[0-9a-f]{12}$/);
  });

  it.each(["ftp://a.com/x", "javascript:alert(1)", "file:///etc/passwd", "not a url", "data:text/html,x"])("rejects %s", (url) => {
    expect(() => sidecarPath({ kind: "url", url })).toThrow(SidecarPathError);
  });
});

describe("createSidecar and readSidecarMeta", () => {
  it("writes front matter and an empty comment block that round-trip", () => {
    const text = createSidecar({ kind: "url", url: "https://a.com/x?y=1#frag" }, { created: CREATED });
    expect(text).toBe(`---\nsource: "https://a.com/x?y=1"\naccess: shared\ncreated: ${CREATED}\n---\n\n<!--inplan v1\n[]\n-->\n`);
    expect(readSidecarMeta(text)).toEqual({ source: "https://a.com/x?y=1", access: "shared", created: CREATED });
    const doc = parse(text);
    expect(doc.comments).toEqual([]);
    expect(serialize(doc)).toBe(text);
  });

  it("defaults access from the opener, or takes it", () => {
    expect(readSidecarMeta(createSidecar({ kind: "file", path: "a.md" }, { created: CREATED, opener: "agent" })).access).toBe("agent");
    expect(readSidecarMeta(createSidecar({ kind: "file", path: "a.md" }, { created: CREATED, opener: "member" })).access).toBe("shared");
    expect(readSidecarMeta(createSidecar({ kind: "file", path: "a.md" }, { created: CREATED, opener: "agent", access: "review" })).access).toBe("review");
  });

  it("quotes sources that YAML would misread", () => {
    for (const path of ["notes: draft.md", "#hash.md", "a 'b' \"c\".md", "ü/ñ.md"]) {
      expect(readSidecarMeta(createSidecar({ kind: "file", path }, { created: CREATED })).source).toBe(path);
    }
  });

  it("refuses locations without a sidecar", () => {
    expect(() => createSidecar({ kind: "plan" }, { created: CREATED })).toThrow(SidecarPathError);
    expect(() => createSidecar({ kind: "new" }, { created: CREATED })).toThrow(SidecarPathError);
    expect(() => createSidecar({ kind: "file", path: "x.inplan.md" }, { created: CREATED })).toThrow(SidecarPathError);
    expect(() => createSidecar({ kind: "file", path: "../x" }, { created: CREATED })).toThrow(SidecarPathError);
  });

  it("reads hand-edited front matter", () => {
    const text = [
      "\uFEFF",
      "---  ",
      "# a note",
      "Source:   'https://a.com/it''s'   ",
      "ACCESS: Agent only   # changed by hand",
      "created: \"2026-01-01\"",
      "other: [1, 2]",
      "...",
      "",
      "<!--inplan v1",
      "[]",
      "-->",
    ].join("\r\n");
    expect(readSidecarMeta(text)).toEqual({ source: "https://a.com/it's", access: "agent", created: "2026-01-01" });
  });

  it("reads a plain unquoted URL, keeping its own '#'", () => {
    expect(readSidecarMeta("---\nsource: https://a.com/#/route # a comment\n---\n").source).toBe("https://a.com/#/route");
  });

  it("gives nulls for text without usable front matter, never throwing", () => {
    const empty = { source: null, access: null, created: null };
    expect(readSidecarMeta("")).toEqual(empty);
    expect(readSidecarMeta("# Just markdown\n")).toEqual(empty);
    expect(readSidecarMeta("---\nsource: x\n")).toEqual(empty); // never closed
    expect(readSidecarMeta("---\nsource: x\n<!--inplan v1\n[]\n-->\n")).toEqual(empty); // ran into the block
    expect(readSidecarMeta("---\naccess: everyone\nsource: \"broken\n---\n")).toEqual({ source: "broken", access: null, created: null });
    expect(readSidecarMeta("---\nsource:\naccess: ''\n---\n")).toEqual(empty);
    expect(readSidecarMeta('---\nsource: "a\\q"\n---\n').source).toBe("a\\q");
  });

  it("parses access tolerantly", () => {
    expect(parseAccess("Shared")).toBe("shared");
    expect(parseAccess("user_only")).toBe("user");
    expect(parseAccess(" REVIEW ")).toBe("review");
    expect(parseAccess("admin")).toBeNull();
    expect(parseAccess(undefined)).toBeNull();
  });
});

describe("setSidecarAccess and setSidecarSource", () => {
  const base = createSidecar({ kind: "url", url: "https://a.com/" }, { created: CREATED });
  const withComments = serialize({
    ...parse(base),
    comments: [{ id: "cmt-aaaaaa", anchor: "doc", text: "hi", author: "A <a@x>", date: CREATED, resolved: false }],
  });

  it("changes only the access line", () => {
    const next = setSidecarAccess(withComments, "review");
    expect(readSidecarMeta(next).access).toBe("review");
    expect(next.replace("access: review", "access: shared")).toBe(withComments);
    expect(parse(next).comments).toEqual(parse(withComments).comments);
  });

  it("adds an access line when there is none, and front matter when there is no block", () => {
    const noAccess = "---\nsource: \"https://a.com/\"\n---\n\nbody\n";
    expect(setSidecarAccess(noAccess, "user")).toBe("---\nsource: \"https://a.com/\"\naccess: user\n---\n\nbody\n");
    expect(setSidecarAccess("<!--inplan v1\n[]\n-->\n", "agent")).toBe("---\naccess: agent\n---\n\n<!--inplan v1\n[]\n-->\n");
    expect(setSidecarAccess("", "agent")).toBe("---\naccess: agent\n---\n\n<!--inplan v1\n[]\n-->\n");
  });

  it("keeps CRLF line endings and a BOM", () => {
    const crlf = "\uFEFF---\r\nsource: x\r\naccess: shared\r\n---\r\n";
    expect(setSidecarAccess(crlf, "agent")).toBe("\uFEFF---\r\nsource: x\r\naccess: agent\r\n---\r\n");
    expect(setSidecarAccess("\uFEFFhello\r\n", "agent")).toBe("\uFEFF---\r\naccess: agent\r\n---\r\n\r\nhello\r\n");
  });

  it("refuses an unknown mode or key", () => {
    expect(() => setSidecarAccess(base, "everyone" as never)).toThrow(/unknown access/);
    expect(() => setFrontMatterField(base, "bad key", "x")).toThrow(/bad front matter key/);
  });

  it("re-points the source", () => {
    const next = setSidecarSource(withComments, "http://localhost:5174/");
    expect(readSidecarMeta(next)).toMatchObject({ source: "http://localhost:5174/", access: "shared" });
    expect(parse(next).comments).toHaveLength(1);
  });
});

describe("sidecarResource and the review view", () => {
  it("maps a sidecar back to its resource", () => {
    const url = "https://a.com/x";
    const path = sidecarPath({ kind: "url", url })!;
    expect(sidecarResource(path, createSidecar({ kind: "url", url }, { created: CREATED }))).toEqual({ kind: "url", url });
    expect(sidecarResource(path, "---\nsource: javascript:x\n---\n")).toBeNull();
    expect(sidecarResource(path, null)).toBeNull();
    expect(sidecarResource("docs/a.docx.inplan.md", null)).toEqual({ kind: "file", path: "docs/a.docx" });
    expect(sidecarResource(".ap-plan/web/notes.md.inplan.md", null)).toEqual({ kind: "file", path: ".ap-plan/web/notes.md" });
    expect(sidecarResource("docs/a.docx", null)).toBeNull();
  });

  it("opens sidecars in the review view with the right source", () => {
    expect(isReviewPath("/w/docs/a.docx.inplan.md")).toBe(true);
    expect(isReviewPath("/w/a.review.html")).toBe(true);
    expect(isReviewPath("/w/plan.md")).toBe(false);
    const web = createSidecar({ kind: "url", url: "https://a.com/x" }, { created: CREATED });
    expect(readReviewSource("/w/.ap-plan/web/url_a.com_0123456789ab.inplan.md", parse(web).body)).toBe("https://a.com/x");
    expect(readReviewSource("/w/.ap-plan/web/url_a.com_0123456789ab.inplan.md", "---\nsource: javascript:x\n---")).toBeNull();
    // A file's sidecar shows the file beside it, whatever its front matter says.
    expect(readReviewSource("/w/docs/a.docx.inplan.md", "---\nsource: \"../../etc/passwd\"\n---")).toBe("a.docx");
    expect(readReviewSource("C:\\w\\docs\\a.docx.inplan.md", "")).toBe("a.docx");
    expect(readReviewSource("/w/.inplan.md", "")).toBeNull();
    expect(readReviewSource("/w/a.review.html", '<iframe data-inplan-src="https://b.com/" src="https://b.com/"></iframe>')).toBe("https://b.com/");
  });
});
