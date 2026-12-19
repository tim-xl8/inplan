// SPDX-License-Identifier: AGPL-3.0-or-later
//
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { bindReviewWindowLifecycle, createReviewHost, hostOriginOf, reviewPageHandler } from "../src/main/reviewHost";

const source = (src: string, port = 4000) => ({
  url: `http://127.0.0.1:${port}/x?t=tok`, origin: `http://127.0.0.1:${port}`, fallbackUrl: src, close: vi.fn(async () => {}),
});

const fake = () => {
  const made: Array<ReturnType<typeof source>> = [];
  const start = vi.fn(async (src: string) => {
    const p = source(src, 4000 + made.length);
    made.push(p);
    return p;
  });
  return { start, made };
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

const doc = "/w/a.review.html";
const windowUrl = "http://localhost:5173/";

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
  it("still replaces a document's proxy when stopping the old one fails, and logs why", async () => {
    const { start, made } = fake();
    const log = vi.fn();
    const host = createReviewHost(start, log);
    await host.page("a.html", doc, windowUrl);
    made[0]!.close.mockRejectedValue(new Error("EPIPE"));
    const next = await host.page("b.html", doc, windowUrl);
    expect(next).toMatchObject({ url: made[1]!.url });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("could not stop the proxy"));
    expect(host.size).toBe(1);
    await host.closeAll();
  });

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

  it("replaces an in-flight startup without exposing its URL or starting the next proxy before disposal", async () => {
    const old = source("a.html");
    const next = source("b.html", 4001);
    const startup = deferred<typeof old>();
    const stopping = deferred<void>();
    old.close.mockReturnValue(stopping.promise);
    const start = vi.fn().mockReturnValueOnce(startup.promise).mockResolvedValueOnce(next);
    const host = createReviewHost(start);

    const first = host.page("a.html", doc, windowUrl);
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    const second = host.page("b.html", doc, windowUrl);
    startup.resolve(old);
    expect(await first).toBeNull();
    expect(old.close).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);

    stopping.resolve();
    expect(await second).toEqual({ url: next.url, viewerOrigin: next.origin, fallbackUrl: "b.html" });
    expect(host.size).toBe(1);
    await host.closeAll();
    expect(old.close).toHaveBeenCalledTimes(1);
    expect(next.close).toHaveBeenCalledTimes(1);
    expect(host.size).toBe(0);
  });

  it("closes a pending startup once even if cleanup is requested more than once", async () => {
    const proxy = source("https://site.test/a");
    const startup = deferred<typeof proxy>();
    const start = vi.fn(() => startup.promise);
    const host = createReviewHost(start);
    const answer = host.page(proxy.fallbackUrl, doc, windowUrl);
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    const closed = host.close(doc);
    const closedAgain = host.closeAll();

    startup.resolve(proxy);
    await Promise.all([closed, closedAgain]);
    expect(await answer).toBeNull();
    expect(proxy.close).toHaveBeenCalledTimes(1);
    expect(host.size).toBe(0);
  });

  it("cancels queued replacements on closeAll and leaves a later document's proxy alone", async () => {
    const old = source("a.html");
    const next = source("b.html", 4001);
    const startup = deferred<typeof old>();
    const start = vi.fn((src: string) => src === "a.html" ? startup.promise : Promise.resolve(next));
    const host = createReviewHost(start);
    const first = host.page("a.html", doc, windowUrl);
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    const queued = host.page("queued.html", doc, windowUrl);
    const closed = host.closeAll();
    const current = host.page("b.html", "/w/b.review.html", windowUrl);

    expect(await current).toMatchObject({ url: next.url });
    startup.resolve(old);
    await closed;
    expect(await Promise.all([first, queued])).toEqual([null, null]);
    expect(start.mock.calls.map(([src]) => src)).toEqual(["a.html", "b.html"]);
    expect(old.close).toHaveBeenCalledTimes(1);
    expect(next.close).not.toHaveBeenCalled();
    expect(host.size).toBe(1);
    await host.closeAll();
  });

  it("does not fall back to the original URL when a cancelled startup rejects", async () => {
    const startup = deferred<never>();
    const start = vi.fn(() => startup.promise);
    const host = createReviewHost(start);
    const answer = host.page("https://site.test/", doc, windowUrl);
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    const closed = host.closeAll();
    startup.reject(new Error("could not start"));
    await closed;
    expect(await answer).toBeNull();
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

describe("review window lifecycle", () => {
  it.each(["did-navigate", "render-process-gone", "closed"] as const)("cleans up pending startup on %s", async (event) => {
    const proxy = source("a.html");
    const startup = deferred<typeof proxy>();
    const start = vi.fn(() => startup.promise);
    const host = createReviewHost(start);
    const closed = vi.spyOn(host, "closeAll");
    const win = Object.assign(new EventEmitter(), { webContents: new EventEmitter() });
    bindReviewWindowLifecycle(host, win);
    const answer = host.page("a.html", doc, windowUrl);
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));

    win.webContents.emit("did-navigate-in-page");
    win.webContents.emit("did-frame-navigate");
    expect(closed).not.toHaveBeenCalled();
    (event === "closed" ? win : win.webContents).emit(event);
    expect(closed).toHaveBeenCalledOnce();

    startup.resolve(proxy);
    await closed.mock.results[0]!.value;
    expect(await answer).toBeNull();
    expect(proxy.close).toHaveBeenCalledTimes(1);
    expect(host.size).toBe(0);
  });
});

function ipcFixture() {
  const page = vi.fn(async (src: string) => ({ url: src }));
  const webContents = { isDestroyed: vi.fn(() => false), mainFrame: {}, getURL: vi.fn(() => windowUrl) };
  const win = { isDestroyed: vi.fn(() => false), webContents };
  return { host: { page }, session: { paths: { file: doc } }, win, event: { sender: webContents, senderFrame: webContents.mainFrame } };
}

describe("review page IPC", () => {
  it("returns null without a review session, a live window, or a non-empty string source", () => {
    const { host, session, win, event } = ipcFixture();
    expect(reviewPageHandler(host, null, win, event, "page.html")).toBeNull();
    expect(reviewPageHandler(host, { paths: { file: "/w/a.md" } }, win, event, "page.html")).toBeNull();
    expect(reviewPageHandler(host, session, null, event, "page.html")).toBeNull();
    expect(reviewPageHandler(host, session, win, event, { url: "page.html" })).toBeNull();
    expect(reviewPageHandler(host, session, win, event, " \t")).toBeNull();
    win.isDestroyed.mockReturnValueOnce(true);
    expect(reviewPageHandler(host, session, win, event, "page.html")).toBeNull();
    win.webContents.isDestroyed.mockReturnValueOnce(true);
    expect(reviewPageHandler(host, session, win, event, "page.html")).toBeNull();
    expect(win.webContents.getURL).not.toHaveBeenCalled();
    expect(host.page).not.toHaveBeenCalled();
  });

  it("rejects other senders, subframes, and frames that no longer exist", () => {
    const { host, session, win, event } = ipcFixture();
    expect(reviewPageHandler(host, session, win, { ...event, sender: {} }, "page.html")).toBeNull();
    expect(reviewPageHandler(host, session, win, { ...event, senderFrame: {} }, "page.html")).toBeNull();
    expect(reviewPageHandler(host, session, win, { ...event, senderFrame: null }, "page.html")).toBeNull();
    expect(host.page).not.toHaveBeenCalled();
  });

  it("uses the active document and window URL for the editor's own main frame", async () => {
    const { host, session, win, event } = ipcFixture();
    expect(await reviewPageHandler(host, session, win, event, "page.html")).toEqual({ url: "page.html" });
    expect(host.page).toHaveBeenCalledOnce();
    expect(host.page).toHaveBeenCalledWith("page.html", doc, windowUrl);
  });
});
