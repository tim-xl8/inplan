// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import {
  ACCESS_MODES,
  accessModes,
  canSetAccess,
  defaultAccess,
  descriptorMatches,
  initialTitle,
  parseAddress,
  pickPlugin,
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
