// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The pure part of the desktop's review wiring (proxy lifecycle and the answer given to the renderer).
// The Electron side (IPC handler, preload, window events) is not covered here: UNTESTED IN ELECTRON.

import type { ReviewSource } from "@inplan/review-proxy";
import { describe, expect, it, vi } from "vitest";
import { createReviewHost, hostOriginOf, type StartReviewSource } from "../src/main/reviewHost";

const fake = (): { start: StartReviewSource; made: Array<ReviewSource & { close: ReturnType<typeof vi.fn> }> } => {
  const made: Array<ReviewSource & { close: ReturnType<typeof vi.fn> }> = [];
  const start: StartReviewSource = vi.fn(async (src: string) => {
    const port = 4000 + made.length;
    const p = { url: `http://127.0.0.1:${port}/x?t=tok`, origin: `http://127.0.0.1:${port}`, fallbackUrl: src, close: vi.fn(async () => {}) };
    made.push(p);
    return p;
  });
  return { start, made };
};

describe("hostOriginOf", () => {
  it("is the origin of an http(s) window, and null for a page loaded from disk or garbage", () => {
    expect(hostOriginOf("http://localhost:5173/index.html")).toBe("http://localhost:5173");
    expect(hostOriginOf("https://app.example/x")).toBe("https://app.example");
    expect(hostOriginOf("file:///Applications/inplan/renderer/index.html")).toBeNull();
    expect(hostOriginOf("")).toBeNull();
    expect(hostOriginOf("not a url")).toBeNull();
  });
});

describe("review host", () => {
  it("starts a proxy for the document and answers with its address, origin and the plain fallback", async () => {
    const { start, made } = fake();
    const host = createReviewHost(start);
    const r = await host.page("https://site.test/a", "/w/reviews/a.review.html", "http://localhost:5173/");
    expect(r).toEqual({ url: made[0]!.url, viewerOrigin: made[0]!.origin, fallbackUrl: "https://site.test/a" });
    expect(start).toHaveBeenCalledWith("https://site.test/a", { hostOrigin: "http://localhost:5173", baseDir: "/w/reviews", sameSite: "None" });
    expect(host.size).toBe(1);
  });

  it("replaces the document's earlier proxy when asked again, and closes everything on closeAll", async () => {
    const { start, made } = fake();
    const host = createReviewHost(start);
    await host.page("a.html", "/w/a.review.html", "http://localhost:5173/");
    await host.page("b.html", "/w/a.review.html", "http://localhost:5173/");
    expect(made[0]!.close).toHaveBeenCalledTimes(1);
    expect(host.size).toBe(1);
    await host.page("c.html", "/w/c.review.html", "http://localhost:5173/");
    expect(host.size).toBe(2);
    await host.closeAll();
    expect(made.map((m) => m.close.mock.calls.length)).toEqual([1, 1, 1]);
    expect(host.size).toBe(0);
  });

  it("frames an http(s) source as is (view only) when the window has no usable origin or the proxy fails; a file then cannot be shown", async () => {
    const log = vi.fn();
    const { start } = fake();
    const host = createReviewHost(start, log);
    expect(await host.page("https://site.test/", "/w/a.review.html", "file:///app/index.html")).toEqual({ url: "https://site.test/" });
    expect(await host.page("page.html", "/w/a.review.html", "file:///app/index.html")).toBeNull();
    expect(start).not.toHaveBeenCalled();
    const failing = createReviewHost(async () => {
      throw new Error("ENOENT: no such file");
    }, log);
    expect(await failing.page("missing.html", "/w/a.review.html", "http://localhost:5173/")).toBeNull();
    expect(await failing.page("https://site.test/", "/w/a.review.html", "http://localhost:5173/")).toEqual({ url: "https://site.test/" });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("ENOENT"));
  });
});
