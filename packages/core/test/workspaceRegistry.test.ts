// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import {
  ACCESS_MODES,
  accessModes,
  canSetAccess,
  defaultAccess,
  descriptorMatches,
  initialTitle,
  isHostPluginDescriptor,
  isWorkspacePath,
  parseAddress,
  pickPlugin,
  placeMenu,
  sameLocation,
  tabWidth,
  tabsOverflow,
  upsertPlugin,
  type Access,
  type ResourceLocation,
} from "../src/index";

const plugin = (id: string, score: number | ((l: ResourceLocation) => number)) => ({
  id,
  match: (l: ResourceLocation) => (typeof score === "number" ? score : score(l)),
});

describe("tab width", () => {
  it("shares the strip equally, clamped to 72..220", () => {
    expect(tabWidth(900, 3)).toBe(220); // 300 -> max
    expect(tabWidth(600, 4)).toBe(150);
    expect(tabWidth(601, 4)).toBe(150); // floored
    expect(tabWidth(500, 10)).toBe(72); // 50 -> min
    expect(tabWidth(0, 3)).toBe(220);
    expect(tabWidth(500, 0)).toBe(220);
  });

  it("overflows only once the minimum width no longer fits", () => {
    expect(tabsOverflow(720, 10)).toBe(false);
    expect(tabsOverflow(719, 10)).toBe(true);
    expect(tabsOverflow(500, 0)).toBe(false);
  });
});

describe("plugin selection", () => {
  const file = { kind: "file", path: "a.md" } as const;

  it("picks the highest score and skips zero", () => {
    expect(pickPlugin(file, [plugin("a", 10), plugin("b", 60), plugin("c", 0)])?.id).toBe("b");
    expect(pickPlugin(file, [plugin("a", 0)])).toBeNull();
  });

  it("lets a later plugin win a tie, so a host plugin beats a builtin of equal score", () => {
    expect(pickPlugin(file, [plugin("builtin", 50), plugin("host", 50)])?.id).toBe("host");
  });

  it("ignores a plugin that throws or scores NaN", () => {
    const bad = { id: "bad", match: () => { throw new Error("x"); } };
    expect(pickPlugin(file, [bad, plugin("nan", NaN), plugin("ok", 1)])?.id).toBe("ok");
  });

  it("never picks a plugin for a new tab", () => {
    expect(pickPlugin({ kind: "new" }, [plugin("any", 100)])).toBeNull();
  });

  it("upserts by id, keeping order", () => {
    const list = [plugin("a", 1), plugin("b", 1)];
    const replaced = plugin("a", 5);
    expect(upsertPlugin(list, replaced).map((p) => p.id)).toEqual(["a", "b"]);
    expect(upsertPlugin(list, replaced)[0]).toBe(replaced);
    expect(upsertPlugin(list, plugin("c", 1)).map((p) => p.id)).toEqual(["a", "b", "c"]);
  });
});

describe("host plugin descriptors", () => {
  const url = (u: string): ResourceLocation => ({ kind: "url", url: u });
  it('matches "*" for any web URL, and origins or path prefixes otherwise', () => {
    expect(descriptorMatches({ urls: ["*"] }, url("https://a.com/x"))).toBe(true);
    expect(descriptorMatches({ urls: ["*"] }, { kind: "file", path: "a.html" })).toBe(false);
    expect(descriptorMatches({ urls: ["https://a.com"] }, url("https://a.com/deep/page"))).toBe(true);
    expect(descriptorMatches({ urls: ["https://a.com"] }, url("http://a.com/"))).toBe(false);
    expect(descriptorMatches({ urls: ["https://a.com/app/"] }, url("https://a.com/app/x"))).toBe(true);
    expect(descriptorMatches({ urls: ["https://a.com/app/"] }, url("https://a.com/other"))).toBe(false);
    expect(descriptorMatches({ urls: ["not a url"] }, url("https://a.com/"))).toBe(false);
  });
});

describe("Access", () => {
  it("defaults: member-opened tabs are Shared, agent-opened Agent only", () => {
    expect(defaultAccess("member")).toBe("shared");
    expect(defaultAccess("agent")).toBe("agent");
  });

  it("lists only the modes a plugin offers, in contract order", () => {
    expect(accessModes({ access: ["review", "shared"] })).toEqual(["shared", "review"]);
    expect(accessModes({})).toEqual([]);
    expect(accessModes(null)).toEqual([]);
  });

  it("lets the member pick any offered mode", () => {
    for (const next of ACCESS_MODES) expect(canSetAccess({ access: "agent", opener: "agent" }, next, "member", ACCESS_MODES)).toBe(true);
    expect(canSetAccess({ access: "shared", opener: "member" }, "review", "member", ["shared"])).toBe(false);
  });

  it("lets the agent only widen its own Agent only tab to Shared", () => {
    expect(canSetAccess({ access: "agent", opener: "agent" }, "shared", "agent", ACCESS_MODES)).toBe(true);
    const refused: Array<[Access, "member" | "agent", Access]> = [
      ["shared", "agent", "agent"], // narrowing
      ["agent", "agent", "review"],
      ["agent", "agent", "user"],
      ["user", "agent", "shared"], // the member narrowed it; the agent can't undo that
      ["review", "agent", "shared"],
      ["agent", "member", "shared"], // not its own tab
    ];
    for (const [access, opener, next] of refused) expect(canSetAccess({ access, opener }, next, "agent", ACCESS_MODES)).toBe(false);
  });
});

describe("address field", () => {
  const ok = (s: string) => {
    const r = parseAddress(s);
    if (!r.ok) throw new Error(`${s}: ${r.error}`);
    return r.location;
  };
  it("reads plan.md, paths and URLs", () => {
    expect(ok("plan.md")).toEqual({ kind: "plan" });
    expect(ok("./plan.md")).toEqual({ kind: "plan" });
    expect(ok("docs/report.docx")).toEqual({ kind: "file", path: "docs/report.docx" });
    expect(ok("/docs/a.md")).toEqual({ kind: "file", path: "docs/a.md" });
    expect(ok("notes.md")).toEqual({ kind: "file", path: "notes.md" });
    expect(ok("https://a.com/x?y=1")).toEqual({ kind: "url", url: "https://a.com/x?y=1" });
    expect(ok("example.com")).toEqual({ kind: "url", url: "https://example.com/" });
    expect(ok("example.com/docs")).toEqual({ kind: "url", url: "https://example.com/docs" });
    expect(ok("localhost:3000/x")).toEqual({ kind: "url", url: "http://localhost:3000/x" });
  });
  it("refuses empty input, paths outside the workspace and non-web schemes", () => {
    expect(parseAddress("  ")).toEqual({ ok: false, error: "empty" });
    expect(parseAddress("../secret")).toEqual({ ok: false, error: "outside" });
    expect(parseAddress("docs/../../x")).toEqual({ ok: false, error: "outside" });
    expect(parseAddress("ftp://a.com/x")).toEqual({ ok: false, error: "invalid-url" });
    expect(parseAddress("javascript://x")).toEqual({ ok: false, error: "invalid-url" });
  });
});

describe("locations", () => {
  it("compares and titles locations", () => {
    expect(sameLocation({ kind: "plan" }, { kind: "plan" })).toBe(true);
    expect(sameLocation({ kind: "new" }, { kind: "new" })).toBe(false);
    expect(sameLocation({ kind: "file", path: "a" }, { kind: "file", path: "a" })).toBe(true);
    expect(sameLocation({ kind: "file", path: "a" }, { kind: "url", url: "a" })).toBe(false);
    expect(initialTitle({ kind: "file", path: "docs/report.docx" })).toBe("report.docx");
    expect(initialTitle({ kind: "url", url: "https://a.com/x" })).toBe("a.com");
    expect(initialTitle({ kind: "new" })).toBe("New tab");
  });
});

describe("address field: what becomes a URL, a path or an error", () => {
  const file = (path: string) => ({ ok: true, location: { kind: "file", path } });
  const url = (u: string) => ({ ok: true, location: { kind: "url", url: u } });

  it.each([
    ["..\\x", { ok: false, error: "outside" }], // a backslash traversal, read as ".."
    ["a\\..\\b", { ok: false, error: "outside" }],
    ["a/./../b", { ok: false, error: "outside" }],
    ["/../x", { ok: false, error: "outside" }], // a leading slash does not make ".." harmless
    ["//../x", { ok: false, error: "outside" }],
    ["./../x", { ok: false, error: "outside" }],
    ["..", { ok: false, error: "outside" }],
    ["./", { ok: false, error: "outside" }],
    ["/", { ok: false, error: "outside" }],
    ["C:\\Windows\\x", { ok: false, error: "outside" }], // an absolute Windows path
    ["c:/x", { ok: false, error: "outside" }],
  ])("%j is refused as outside the workspace", (input, expected) => {
    expect(parseAddress(input)).toEqual(expected);
  });

  it.each([
    ["data:text/html,x", { ok: false, error: "invalid-url" }], // a scheme without //: not a file name
    ["javascript:alert(1)", { ok: false, error: "invalid-url" }],
    ["mailto:a@b.test", { ok: false, error: "invalid-url" }],
    ["file:///etc/passwd", { ok: false, error: "invalid-url" }],
    ["blob:https://a.test/uuid", { ok: false, error: "invalid-url" }],
    ["vbscript:x", { ok: false, error: "invalid-url" }],
    ["notes:v2.md", { ok: false, error: "invalid-url" }],
  ])("%j is not taken for a path", (input, expected) => {
    expect(parseAddress(input)).toEqual(expected);
  });

  it("takes a file whose name has a colon when it is typed as a path with ./", () => {
    expect(parseAddress("./notes:v2.md")).toEqual(file("notes:v2.md"));
  });

  it.each([
    ["192.168.1.1:8080/x", "http://192.168.1.1:8080/x"],
    ["192.168.1.1", "http://192.168.1.1/"],
    ["localhost:3000/app", "http://localhost:3000/app"],
    ["localhost", "http://localhost/"],
    ["example.com:8443/a", "https://example.com:8443/a"],
    ["WWW.notes.md", "https://www.notes.md/"], // the www exception: a host, not a markdown file
  ] as const)("%j reads as the web address %j", (input, expected) => {
    expect(parseAddress(input)).toEqual(url(expected));
  });

  it.each([
    ["my notes.md", "my notes.md"], // a space in a file name
    ["foo.bar baz", "foo.bar baz"], // host-like text with a space is a file, not a URL
    ["www.example.com/a b", "www.example.com/a b"], // even with a www host
    ["notes.md", "notes.md"],
    ["docs//a.md", "docs/a.md"], // repeated slashes collapse
    ["./docs/./a.md", "docs/a.md"], // and dot segments drop
    ["docs\\a.md", "docs/a.md"], // a backslash is a separator
    ["  docs/a.md  ", "docs/a.md"],
    ["docs/a.md/", "docs/a.md"],
  ])("%j is the file %j", (input, path) => {
    expect(parseAddress(input)).toEqual(file(path));
  });

  it("reads plan.md however it is typed", () => {
    for (const input of ["plan.md", "./plan.md", "/plan.md", "plan.md/", "\\plan.md"]) expect(parseAddress(input)).toEqual({ ok: true, location: { kind: "plan" } });
    expect(parseAddress("docs/plan.md")).toEqual(file("docs/plan.md"));
  });

  it("never hands back a path isWorkspacePath would refuse", () => {
    for (const input of ["a/b", "a b/c d.md", "docs//x", "./x", "x/./y", "a\\b", "dir/", "é/ü.md"]) {
      const r = parseAddress(input);
      expect(r.ok).toBe(true);
      if (r.ok && r.location.kind === "file") expect(isWorkspacePath(r.location.path)).toBe(true);
    }
  });
});

describe("isWorkspacePath", () => {
  it.each(["a", "a/b", "docs/sub dir/a.md", "plan.md", ".hidden", "a/.hidden/b", "é/ü.md", "a..b", "..a", "a../b"])("takes %j", (path) => {
    expect(isWorkspacePath(path)).toBe(true);
  });

  it.each(["", "..", "../x", "a/..", "a/../b", ".", "./a", "a/./b", "/a", "//a", "a//b", "a/", "C:\\x", "C:x", "c:/x", "a\\b", "a\u0000b", "a\nb", "a\u007fb", "x".repeat(4097)])("refuses %j", (path) => {
    expect(isWorkspacePath(path)).toBe(false);
  });

  it.each([5, null, undefined, {}, [], true])("refuses a value that is not a string: %j", (value) => {
    expect(isWorkspacePath(value)).toBe(false);
  });
});

describe("isHostPluginDescriptor", () => {
  const GOOD = { id: "rw", urls: ["*"], score: 80, label: "Live browser" };

  it("takes a minimal descriptor and one with every optional field well formed", () => {
    expect(isHostPluginDescriptor(GOOD)).toBe(true);
    expect(
      isHostPluginDescriptor({ ...GOOD, urls: [], icon: "<svg/>", access: ["shared", "agent", "user", "review"], menu: [{ id: "a", label: "A" }, { id: "b", label: "B", tone: "danger", checked: false }] }),
    ).toBe(true);
    expect(isHostPluginDescriptor({ ...GOOD, access: [], menu: [] })).toBe(true);
  });

  it.each<[string, unknown]>([
    ["null", null],
    ["a string", "rw"],
    ["an array", [GOOD]],
    ["no id", { ...GOOD, id: undefined }],
    ["an empty id", { ...GOOD, id: "" }],
    ["a numeric id", { ...GOOD, id: 5 }],
    ["no label", { ...GOOD, label: undefined }],
    ["a numeric label", { ...GOOD, label: 5 }],
    ["urls as a string", { ...GOOD, urls: "*" }],
    ["urls with a non-string", { ...GOOD, urls: ["*", 5] }],
    ["no urls", { ...GOOD, urls: undefined }],
    ["no score", { ...GOOD, score: undefined }],
    ["a string score", { ...GOOD, score: "80" }],
    ["an infinite score", { ...GOOD, score: Infinity }],
    ["a negative infinite score", { ...GOOD, score: -Infinity }],
    ["a NaN score", { ...GOOD, score: NaN }],
    ["a numeric icon", { ...GOOD, icon: 5 }],
    ["a null icon", { ...GOOD, icon: null }],
    ["numeric access", { ...GOOD, access: 5 }],
    ["string access", { ...GOOD, access: "shared" }],
    ["null access", { ...GOOD, access: null }],
    ["access with an unknown mode", { ...GOOD, access: ["shared", "root"] }],
    ["access with a non-string", { ...GOOD, access: [1] }],
    ["a string menu", { ...GOOD, menu: "abc" }],
    ["a null menu", { ...GOOD, menu: null }],
    ["a menu with null", { ...GOOD, menu: [null] }],
    ["a menu with a string", { ...GOOD, menu: ["a"] }],
    ["a menu item without id", { ...GOOD, menu: [{ label: "A" }] }],
    ["a menu item with an empty id", { ...GOOD, menu: [{ id: "", label: "A" }] }],
    ["a menu item without label", { ...GOOD, menu: [{ id: "a" }] }],
    ["a menu item with an unknown tone", { ...GOOD, menu: [{ id: "a", label: "A", tone: "loud" }] }],
    ["a menu item with a non-boolean checked", { ...GOOD, menu: [{ id: "a", label: "A", checked: "yes" }] }],
  ])("refuses %s", (_name, value) => {
    expect(isHostPluginDescriptor(value)).toBe(false);
  });
});

describe("accessModes, hardened", () => {
  it("is empty for anything that is not a list of modes", () => {
    for (const access of [5, "shared", {}, { includes: () => true, length: 1 }, null]) {
      expect(accessModes({ access } as never)).toEqual([]);
    }
  });
});

describe("host plugin matching: path prefixes", () => {
  const match = (pattern: string, u: string) => descriptorMatches({ urls: [pattern] }, { kind: "url", url: u });

  it("takes a path prefix as a string prefix of the path, so /app also takes /application (a trailing slash makes it a folder)", () => {
    expect(match("https://a.com/app", "https://a.com/app")).toBe(true);
    expect(match("https://a.com/app", "https://a.com/app/x")).toBe(true);
    expect(match("https://a.com/app", "https://a.com/application")).toBe(true); // pinned: no segment boundary without the slash
    expect(match("https://a.com/app/", "https://a.com/application")).toBe(false);
    expect(match("https://a.com/app/", "https://a.com/app/x")).toBe(true);
    expect(match("https://a.com/app/", "https://a.com/app")).toBe(false);
  });

  it("never crosses origins, schemes or ports", () => {
    expect(match("https://a.com", "https://a.com.evil.test/")).toBe(false);
    expect(match("https://a.com", "http://a.com/")).toBe(false);
    expect(match("https://a.com", "https://a.com:8443/")).toBe(false);
    expect(match("https://a.com", "https://sub.a.com/")).toBe(false);
    expect(match("https://a.com/app", "https://a.com/other")).toBe(false);
  });

  it("skips a bad pattern and never takes a non-web location", () => {
    expect(descriptorMatches({ urls: ["not a url", "https://a.com"] }, { kind: "url", url: "https://a.com/x" })).toBe(true);
    expect(match("not a url", "https://a.com/")).toBe(false);
    expect(descriptorMatches({ urls: ["*"] }, { kind: "file", path: "a.md" })).toBe(false);
    expect(descriptorMatches({ urls: ["*"] }, { kind: "plan" })).toBe(false);
    expect(descriptorMatches({ urls: [] }, { kind: "url", url: "https://a.com/" })).toBe(false);
    expect(match("*", "javascript:alert(1)")).toBe(false);
  });
});

describe("canSetAccess: what the agent may not do", () => {
  const agentTab = { access: "agent" as Access, opener: "agent" as const };

  it("refuses the agent's widening when Shared is not one of the modes the plugin offers", () => {
    expect(canSetAccess(agentTab, "shared", "agent", ["agent", "review"])).toBe(false);
    expect(canSetAccess(agentTab, "shared", "agent", [])).toBe(false);
    expect(canSetAccess(agentTab, "shared", "agent", ["shared"])).toBe(true);
  });

  it("refuses the member a mode the plugin does not offer", () => {
    expect(canSetAccess({ access: "shared", opener: "member" }, "review", "member", ["shared", "agent"])).toBe(false);
    expect(canSetAccess({ access: "shared", opener: "member" }, "bogus" as Access, "member", ACCESS_MODES)).toBe(false);
  });

  it("refuses the agent every change but its own Agent only -> Shared", () => {
    for (const next of ACCESS_MODES) {
      for (const tab of [{ access: "shared" as Access, opener: "member" as const }, { access: "shared" as Access, opener: "agent" as const }, { access: "review" as Access, opener: "agent" as const }, { access: "user" as Access, opener: "member" as const }]) {
        expect(canSetAccess(tab, next, "agent", ACCESS_MODES)).toBe(false);
      }
    }
    expect(canSetAccess({ access: "agent", opener: "member" }, "shared", "agent", ACCESS_MODES)).toBe(false); // a member's tab, even if set to agent
  });
});

describe("placing a popup menu", () => {
  const VIEW = { width: 800, height: 600 };
  const SIZE = { width: 260, height: 400 };

  it("aligns the right edges and opens below when it fits", () => {
    expect(placeMenu({ top: 40, bottom: 60, right: 500 }, SIZE, VIEW)).toEqual({ left: 240, top: 64, maxHeight: 532 });
  });

  it("keeps the menu inside the viewport horizontally", () => {
    expect(placeMenu({ top: 40, bottom: 60, right: 790 }, SIZE, VIEW).left).toBe(530);
    expect(placeMenu({ top: 40, bottom: 60, right: 1200 }, SIZE, VIEW).left).toBe(536); // 800 - 260 - 4
    expect(placeMenu({ top: 40, bottom: 60, right: 100 }, SIZE, VIEW).left).toBe(4);
    expect(placeMenu({ top: 40, bottom: 60, right: 100 }, { width: 900, height: 100 }, VIEW).left).toBe(4); // wider than the viewport: the left edge wins
  });

  it("opens above when there is no room below and more above", () => {
    expect(placeMenu({ top: 530, bottom: 550, right: 500 }, SIZE, VIEW)).toEqual({ left: 240, top: 126, maxHeight: 522 });
  });

  it("when neither side fits, takes the larger one and scrolls inside it", () => {
    expect(placeMenu({ top: 150, bottom: 170, right: 500 }, SIZE, VIEW)).toEqual({ left: 240, top: 174, maxHeight: 422 }); // below is larger
    const above = placeMenu({ top: 400, bottom: 420, right: 500 }, { width: 260, height: 700 }, VIEW); // above 392, below 172
    expect(above).toEqual({ left: 240, top: 4, maxHeight: 392 });
  });

  it("prefers below on a tie, and never gives a negative height", () => {
    expect(placeMenu({ top: 296, bottom: 304, right: 500 }, { width: 260, height: 900 }, { width: 800, height: 600 }).top).toBe(308);
    const tiny = placeMenu({ top: 5, bottom: 10, right: 500 }, SIZE, { width: 800, height: 20 });
    expect(tiny.maxHeight).toBeGreaterThanOrEqual(0);
  });
});
