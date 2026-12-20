// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Disposable, ResourceLocation, TabContext, TabState } from "@inplan/core";
import { GOOGLE_LOAD_TIMEOUT_MS, GOOGLE_SCORE, googlePlugin, parseGoogleUrl } from "../src/plugins/google";
import { OPEN_IN_GOOGLE } from "../src/plugins/shared";

const ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-ab";
const url = (u: string): ResourceLocation => ({ kind: "url", url: u });

function makeCtx(link: string, title = link, zoom = 1) {
  const tab: TabState = { id: "g1", location: url(link), title, pluginId: "google", access: "shared", opener: "member", sidecar: null };
  const listeners = new Set<() => void>();
  const ctx = {
    tab,
    zoom,
    host: vi.fn(async () => undefined) as unknown as TabContext["host"],
    setTitle: vi.fn(),
    startedCommenting: vi.fn(),
    setCommentCount: vi.fn(),
    onChange(l: () => void): Disposable {
      listeners.add(l);
      return { dispose: () => listeners.delete(l) };
    },
    setZoom(z: number) {
      ctx.zoom = z;
      listeners.forEach((l) => l());
    },
    listeners,
  };
  return ctx;
}

let host: HTMLElement;
beforeEach(() => {
  // Detached: happy-dom would otherwise really fetch the framed Google page.
  host = document.createElement("div");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("google plugin: links", () => {
  it.each([
    [`https://docs.google.com/document/d/${ID}/edit`, "document", `https://docs.google.com/document/d/${ID}/preview`],
    [`https://docs.google.com/document/d/${ID}/edit?usp=sharing&tab=t.0#heading=h.x`, "document", `https://docs.google.com/document/d/${ID}/preview`],
    [`https://docs.google.com/document/u/1/d/${ID}/view`, "document", `https://docs.google.com/document/d/${ID}/preview`],
    [`https://docs.google.com/document/d/${ID}`, "document", `https://docs.google.com/document/d/${ID}/preview`],
    [`https://docs.google.com/spreadsheets/d/${ID}/edit#gid=12345`, "spreadsheets", `https://docs.google.com/spreadsheets/d/${ID}/preview?gid=12345`],
    [`https://docs.google.com/spreadsheets/d/${ID}/edit?gid=7#gid=7`, "spreadsheets", `https://docs.google.com/spreadsheets/d/${ID}/preview?gid=7`],
    [`https://docs.google.com/presentation/d/${ID}/edit#slide=id.p1`, "presentation", `https://docs.google.com/presentation/d/${ID}/preview`],
    [`https://docs.google.com/presentation/d/${ID}/edit?resourcekey=0-abc`, "presentation", `https://docs.google.com/presentation/d/${ID}/preview?resourcekey=0-abc`],
  ])("normalises %s to /preview", (link, kind, preview) => {
    const doc = parseGoogleUrl(link)!;
    expect(doc).not.toBeNull();
    expect(doc.kind).toBe(kind);
    expect(doc.id).toBe(ID);
    expect(doc.previewUrl).toBe(preview);
    expect(googlePlugin.match(url(link))).toBe(GOOGLE_SCORE);
  });

  it.each([
    `http://docs.google.com/document/d/${ID}/edit`,
    `https://docs.google.com.evil.test/document/d/${ID}/edit`,
    `https://evil.test/docs.google.com/document/d/${ID}/edit`,
    `https://docs.google.com:8443/document/d/${ID}/edit`,
    `https://drive.google.com/file/d/${ID}/view`,
    `https://docs.google.com/forms/d/${ID}/edit`,
    "https://docs.google.com/document/create",
    "https://docs.google.com/document/d/short/edit",
    `https://docs.google.com/document/d/${ID}/../../forms/d/x`,
    "not a url",
    // Account prefixes: only /u/<digits>/, once.
    `https://docs.google.com/document/u/abc/d/${ID}/edit`,
    `https://docs.google.com/document/u//d/${ID}/edit`,
    `https://docs.google.com/document/u/1/u/2/d/${ID}/edit`,
    `https://docs.google.com/document/u/1/${ID}/edit`,
    // Encoded traversal, a dot in the id, no /d/ segment, an id with other characters after it.
    `https://docs.google.com/document/d/${ID}%2f..%2fforms`,
    `https://docs.google.com/document/d/${ID}%2e%2e/edit`,
    "https://docs.google.com/document/d/abcdefghij.klmnop/edit",
    `https://docs.google.com/document/${ID}/edit`,
    `https://docs.google.com/spreadsheets/${ID}`,
    `https://docs.google.com/document/d/${ID}!/edit`,
  ])("does not take %s", (link) => {
    expect(googlePlugin.match(url(link))).toBe(0);
  });

  it.each([
    // The link in Google's own app: as given, normalised by URL (host lowercased, default port dropped), fragment kept.
    [`https://docs.google.com/document/d/${ID}/edit#heading=h.x`, `https://docs.google.com/document/d/${ID}/edit#heading=h.x`],
    [`https://DOCS.google.com/document/d/${ID}/edit`, `https://docs.google.com/document/d/${ID}/edit`],
    [`https://docs.google.com:443/presentation/d/${ID}/edit#slide=id.p2`, `https://docs.google.com/presentation/d/${ID}/edit#slide=id.p2`],
    [`https://docs.google.com/document/u/2/d/${ID}/edit?usp=sharing`, `https://docs.google.com/document/u/2/d/${ID}/edit?usp=sharing`],
  ])("opens %s in Google as %s", (link, open) => {
    expect(parseGoogleUrl(link)?.openUrl).toBe(open);
  });

  it.each([
    [`https://docs.google.com/spreadsheets/d/${ID}/edit?gid=abc`, `https://docs.google.com/spreadsheets/d/${ID}/preview`],
    [`https://docs.google.com/spreadsheets/d/${ID}/edit?gid=1x`, `https://docs.google.com/spreadsheets/d/${ID}/preview`],
    [`https://docs.google.com/spreadsheets/d/${ID}/edit#gid=abc`, `https://docs.google.com/spreadsheets/d/${ID}/preview`],
    [`https://docs.google.com/spreadsheets/d/${ID}/edit?gid=`, `https://docs.google.com/spreadsheets/d/${ID}/preview`],
    [`https://docs.google.com/document/d/${ID}/edit?gid=5`, `https://docs.google.com/document/d/${ID}/preview`],
  ])("drops a sheet tab that is not a number: %s", (link, preview) => {
    expect(parseGoogleUrl(link)?.previewUrl).toBe(preview);
  });

  it("does not take files, plan.md or a new tab", () => {
    expect(googlePlugin.match({ kind: "file", path: "a.gdoc" })).toBe(0);
    expect(googlePlugin.match({ kind: "plan" })).toBe(0);
    expect(googlePlugin.match({ kind: "new" })).toBe(0);
  });

  it("scores above a generic web plugin and has no Access modes", () => {
    expect(GOOGLE_SCORE).toBeGreaterThan(100);
    expect(googlePlugin.access).toBeUndefined();
    expect(googlePlugin.icon!(url(`https://docs.google.com/document/d/${ID}/edit`))).toMatch(/^<svg/);
  });
});

describe("google plugin: render", () => {
  const link = `https://docs.google.com/spreadsheets/d/${ID}/edit#gid=3`;

  it("frames Google's /preview page with an Open in Google notice", () => {
    const ctx = makeCtx(link);
    googlePlugin.render(host, ctx);
    const frame = host.querySelector("iframe")!;
    expect(frame.getAttribute("src")).toBe(`https://docs.google.com/spreadsheets/d/${ID}/preview?gid=3`);
    expect(frame.getAttribute("sandbox")).toContain("allow-scripts");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    const a = host.querySelector("a")!;
    expect(a.textContent).toBe("Open in Google Sheets");
    expect(a.getAttribute("href")).toBe(link);
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("titles the tab by document type while it still shows the link", () => {
    const ctx = makeCtx(link);
    googlePlugin.render(host, ctx);
    expect(ctx.setTitle).toHaveBeenCalledWith("Google Sheet");
    const ctx2 = makeCtx(`https://docs.google.com/document/d/${ID}/edit`, "docs.google.com/document/d/…");
    googlePlugin.render(document.createElement("div"), ctx2);
    expect(ctx2.setTitle).toHaveBeenCalledWith("Google Doc");
    const ctx3 = makeCtx(`https://docs.google.com/presentation/d/${ID}/edit`, "");
    googlePlugin.render(document.createElement("div"), ctx3);
    expect(ctx3.setTitle).toHaveBeenCalledWith("Google Slides");
  });

  it("keeps a title the page or member already set", () => {
    const ctx = makeCtx(link, "Q3 budget");
    googlePlugin.render(host, ctx);
    expect(ctx.setTitle).not.toHaveBeenCalled();
  });

  it("shows a notice with an Open in Google link when the frame never loads", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    googlePlugin.render(host, makeCtx(`https://docs.google.com/document/d/${ID}/edit`));
    vi.advanceTimersByTime(GOOGLE_LOAD_TIMEOUT_MS + 1);
    expect(host.querySelector("iframe")).toBeNull();
    const alert = host.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("This Google Doc didn't load here.");
    expect(alert.querySelector("a")?.getAttribute("href")).toBe(`https://docs.google.com/document/d/${ID}/edit`);
  });

  // A browser fires `load` for whatever the frame ends up showing, Google's refusal page included, and iframes have no
  // `error` event: so a loaded frame is kept, and the bar above it (always there) is the way out.
  it("keeps the frame and its Open in Google bar once it fired load, however long it then takes", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    googlePlugin.render(host, makeCtx(link));
    host.querySelector("iframe")!.dispatchEvent(new Event("load"));
    vi.advanceTimersByTime(GOOGLE_LOAD_TIMEOUT_MS * 2);
    expect(host.querySelector("iframe")).not.toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector("a")?.textContent).toBe("Open in Google Sheets");
  });

  it("does not act on an error event: there is no such signal to detect a refusal by", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    googlePlugin.render(host, makeCtx(link));
    host.querySelector("iframe")!.dispatchEvent(new Event("error"));
    expect(host.querySelector("iframe")).not.toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    vi.advanceTimersByTime(GOOGLE_LOAD_TIMEOUT_MS + 1); // and still only the missing load gives it up
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("applies and follows the toolbar zoom", () => {
    const ctx = makeCtx(link, link, 1.5);
    googlePlugin.render(host, ctx);
    const frame = host.querySelector("iframe")!;
    expect(frame.style.transform).toBe("scale(1.5)");
    expect(frame.style.transformOrigin).toBe("0 0");
    expect(frame.style.width).toMatch(/^66\.66/);
    expect(frame.style.height).toBe(frame.style.width);
    ctx.setZoom(2);
    expect(frame.style.transform).toBe("scale(2)");
    expect(frame.style.width).toBe("50%");
    expect(frame.style.height).toBe("50%");
    ctx.setZoom(1); // back to exactly 100% after a non-1 value: the frame fills the box again
    expect(frame.style.transform).toBe("");
    expect(frame.style.width).toBe("100%");
    expect(frame.style.height).toBe("100%");
  });

  it("explains itself for a location it doesn't take", () => {
    const ctx = makeCtx("https://example.com/");
    googlePlugin.render(host, ctx);
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/isn't a Google Docs, Sheets or Slides link/);
  });

  it("cleans up on dispose", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ctx = makeCtx(link);
    const d = googlePlugin.render(host, ctx);
    d.dispose();
    expect(host.childNodes.length).toBe(0);
    expect(ctx.listeners.size).toBe(0);
    vi.advanceTimersByTime(GOOGLE_LOAD_TIMEOUT_MS * 2);
    expect(host.childNodes.length).toBe(0);
  });
});

describe("google plugin: menu", () => {
  it.each([
    ["document", "Open in Google Docs"],
    ["spreadsheets", "Open in Google Sheets"],
    ["presentation", "Open in Google Slides"],
  ])("%s offers %s", (kind, label) => {
    expect(googlePlugin.menu!(makeCtx(`https://docs.google.com/${kind}/d/${ID}/edit`) as unknown as TabContext)).toEqual([{ id: OPEN_IN_GOOGLE, label }]);
  });

  it("opens the document in Google in a new window", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const link = `https://docs.google.com/document/u/0/d/${ID}/edit?usp=sharing`;
    await googlePlugin.onMenu!(OPEN_IN_GOOGLE, makeCtx(link) as unknown as TabContext);
    expect(open).toHaveBeenCalledWith(link, "_blank", "noopener,noreferrer");
  });

  it("ignores other items", async () => {
    const open = vi.spyOn(window, "open");
    await googlePlugin.onMenu!("other", makeCtx(`https://docs.google.com/document/d/${ID}/edit`) as unknown as TabContext);
    expect(open).not.toHaveBeenCalled();
  });
});
