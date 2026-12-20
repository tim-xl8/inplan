// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { Disposable, ResourceLocation, TabContext, TabState } from "@inplan/core";
import { OPEN_IN_GOOGLE, fileExtension, makeFrame, openInNewWindow, safeHttpUrl, showNotice, watchZoom } from "../src/plugins/shared";

const file = (path: string): ResourceLocation => ({ kind: "file", path });

describe("fileExtension", () => {
  it.each([
    ["report.docx", "docx"],
    ["Report.DOCX", "docx"],
    ["a/b/c.d/report.xlsx", "xlsx"],
    ["archive.tar.gz", "gz"],
    ["C:\\Users\\me\\deck.PPTX", "pptx"],
    ["docs\\nested/mixed.ods", "ods"],
    ["dir.docx/readme", ""],
    ["dir.docx\\readme", ""],
    [".docx", ""],
    [".hidden.docx", "docx"],
    ["noextension", ""],
    ["trailingdot.", ""],
    ["", ""],
  ])("%j -> %j", (path, ext) => {
    expect(fileExtension(file(path))).toBe(ext);
  });

  it("is empty for anything that is not a file", () => {
    expect(fileExtension({ kind: "url", url: "https://a.test/x.docx" })).toBe("");
    expect(fileExtension({ kind: "plan" })).toBe("");
    expect(fileExtension({ kind: "new" })).toBe("");
  });
});

describe("safeHttpUrl", () => {
  it.each([
    ["http://a.test", "http://a.test/"],
    ["https://a.test/x?y=1#z", "https://a.test/x?y=1#z"],
    ["HTTPS://A.TEST:443/p", "https://a.test/p"],
    ["https://docs.google.com/document/d/abc/edit", "https://docs.google.com/document/d/abc/edit"],
  ])("takes %s as %s", (input, out) => {
    expect(safeHttpUrl(input)).toBe(out);
  });

  it.each([
    "//evil.test",
    "/relative/path",
    "relative",
    "data:text/html,<script>alert(1)</script>",
    "javascript:alert(1)",
    "ftp://a.test/file",
    "file:///etc/passwd",
    "blob:https://a.test/uuid",
    "mailto:a@b.test",
    "",
    "   ",
    "not a url",
  ])("refuses %j", (input) => {
    expect(() => safeHttpUrl(input)).toThrow("No link to open.");
  });

  it.each([42, null, undefined, {}, [], true, Symbol.for("x")])("refuses a value that is not a string: %s", (input) => {
    expect(() => safeHttpUrl(input)).toThrow("No link to open.");
  });
});

describe("showNotice", () => {
  it("replaces the host's content with one status line", () => {
    const host = document.createElement("div");
    host.innerHTML = "<p>old</p><p>older</p>";
    const el = showNotice(host, "Loading…");
    expect(host.childNodes.length).toBe(1);
    expect(host.firstChild).toBe(el);
    expect(el.textContent).toBe("Loading…");
    expect(el.className).toBe("ap-ws-notice");
    expect(el.getAttribute("role")).toBe("status");
  });

  it("marks an error as an alert", () => {
    const host = document.createElement("div");
    const el = showNotice(host, "Couldn't show this file.", "error");
    expect(el.className).toBe("ap-ws-notice ap-ws-notice--error");
    expect(el.getAttribute("role")).toBe("alert");
  });

  it("treats the text as text, not markup", () => {
    const host = document.createElement("div");
    showNotice(host, '<img src=x onerror="alert(1)">');
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toBe('<img src=x onerror="alert(1)">');
  });
});

describe("makeFrame", () => {
  it("fills the tab and carries its title", () => {
    const f = makeFrame("report.docx");
    expect(f.tagName).toBe("IFRAME");
    expect(f.title).toBe("report.docx");
    expect(f.className).toBe("ap-ws-frame");
    expect([f.style.width, f.style.height, f.style.border, f.style.display]).toEqual(["100%", "100%", "0px", "block"]);
  });
});

describe("watchZoom", () => {
  function zoomCtx(zoom: number) {
    const listeners = new Set<() => void>();
    const tab: TabState = { id: "t", location: file("a.docx"), title: "a", pluginId: "office", access: "shared", opener: "member", sidecar: null };
    const ctx = {
      tab,
      zoom,
      host: vi.fn(),
      setTitle: vi.fn(),
      startedCommenting: vi.fn(),
      setCommentCount: vi.fn(),
      onChange(l: () => void): Disposable {
        listeners.add(l);
        return { dispose: () => listeners.delete(l) };
      },
      change: (patch: { zoom?: number; title?: string } = {}) => {
        if (patch.zoom !== undefined) ctx.zoom = patch.zoom;
        if (patch.title !== undefined) ctx.tab.title = patch.title;
        [...listeners].forEach((l) => l());
      },
      listeners,
    };
    return ctx;
  }

  it("applies the zoom now, then on each real change", () => {
    const ctx = zoomCtx(1.5);
    const apply = vi.fn();
    watchZoom(ctx as unknown as TabContext, apply);
    expect(apply.mock.calls).toEqual([[1.5]]);
    ctx.change({ zoom: 2 });
    ctx.change({ zoom: 0.5 });
    expect(apply.mock.calls).toEqual([[1.5], [2], [0.5]]);
  });

  it("ignores a change that arrives with the zoom unchanged (a title or tab change)", () => {
    const ctx = zoomCtx(1);
    const apply = vi.fn();
    watchZoom(ctx as unknown as TabContext, apply);
    ctx.change({ title: "renamed" });
    ctx.change();
    ctx.change({ zoom: 1 });
    expect(apply).toHaveBeenCalledTimes(1);
    ctx.change({ zoom: 3 });
    ctx.change({ zoom: 3 });
    expect(apply.mock.calls).toEqual([[1], [3]]);
  });

  it("stops following once disposed", () => {
    const ctx = zoomCtx(1);
    const apply = vi.fn();
    const stop = watchZoom(ctx as unknown as TabContext, apply);
    expect(ctx.listeners.size).toBe(1);
    stop();
    expect(ctx.listeners.size).toBe(0);
    ctx.change({ zoom: 2 });
    expect(apply).toHaveBeenCalledTimes(1);
  });
});

describe("openInNewWindow", () => {
  let open: MockInstance<typeof window.open>;
  beforeEach(() => {
    open = vi.spyOn(window, "open");
  });
  afterEach(() => vi.restoreAllMocks());

  it("opens a URL given up front straight away, without an opener", async () => {
    open.mockReturnValue(null);
    await openInNewWindow("https://a.test/x");
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith("https://a.test/x", "_blank", "noopener,noreferrer");
  });

  it("opens a blank window at once for a URL still to come, then points it there", async () => {
    const early = { opener: "set", location: { href: "" }, close: vi.fn() };
    open.mockReturnValue(early as unknown as Window);
    let answer!: (url: string) => void;
    const done = openInNewWindow(new Promise<string>((r) => (answer = r)));
    expect(open).toHaveBeenCalledWith("about:blank", "_blank"); // synchronously, while the click still counts
    expect(early.opener).toBeNull();
    answer("https://docs.google.com/document/d/abc/edit");
    await done;
    expect(early.location.href).toBe("https://docs.google.com/document/d/abc/edit");
    expect(early.close).not.toHaveBeenCalled();
  });

  it("closes the blank window and rethrows when the URL is unusable or never comes", async () => {
    const early = { opener: null, location: { href: "" }, close: vi.fn() };
    open.mockReturnValue(early as unknown as Window);
    await expect(openInNewWindow(Promise.resolve("javascript:alert(1)"))).rejects.toThrow("No link to open.");
    expect(early.close).toHaveBeenCalledTimes(1);
    expect(early.location.href).toBe("");
    await expect(openInNewWindow(Promise.reject(new Error("host said no")))).rejects.toThrow("host said no");
    expect(early.close).toHaveBeenCalledTimes(2);
  });

  it("still opens the URL when a blank window is not available (a blocked popup)", async () => {
    open.mockReturnValueOnce(null).mockReturnValue(null);
    await openInNewWindow(Promise.resolve("https://a.test/late"));
    expect(open).toHaveBeenLastCalledWith("https://a.test/late", "_blank", "noopener,noreferrer");
  });
});

describe("OPEN_IN_GOOGLE", () => {
  it("is one id, shared by both plugins", async () => {
    expect(OPEN_IN_GOOGLE).toBe("open-in-google");
    const { officePlugin } = await import("../src/plugins/office");
    const { googlePlugin } = await import("../src/plugins/google");
    const office = officePlugin.menu!({ tab: { location: file("a.docx") } } as unknown as TabContext);
    const google = googlePlugin.menu!({ tab: { location: { kind: "url", url: "https://docs.google.com/document/d/abcdefghij12/edit" } } } as unknown as TabContext);
    expect(office[0]!.id).toBe(OPEN_IN_GOOGLE);
    expect(google[0]!.id).toBe(OPEN_IN_GOOGLE);
  });
});
