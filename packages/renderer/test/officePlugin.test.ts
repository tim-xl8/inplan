// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Disposable, HostRequest, ResourceLocation, TabContext, TabState } from "@inplan/core";

vi.mock("../src/plugins/office/sources", async (orig) => ({
  ...(await orig<typeof import("../src/plugins/office/sources")>()),
  rendererScripts: vi.fn(async (kind: string) => [`/* renderer for ${kind} */`]),
}));

import { OFFICE_FAILED, OFFICE_RENDER_TIMEOUT_MS, OFFICE_SCORE, looksLike, officeKind, officePlugin } from "../src/plugins/office";
import { OPEN_IN_GOOGLE } from "../src/plugins/shared";
import { FRAME_SANDBOX, MSG } from "../src/plugins/office/frame";
import { rendererScripts } from "../src/plugins/office/sources";

const file = (path: string): ResourceLocation => ({ kind: "file", path });
const PK = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
const OLE = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

interface TestCtx extends TabContext {
  requests: HostRequest[];
  setZoom(z: number): void;
  listeners: Set<() => void>;
}

function makeCtx(path: string, answer: (req: HostRequest) => unknown = () => ({ url: "https://host.test/file" }), zoom = 1): TestCtx {
  const tab: TabState = { id: "t1", location: file(path), title: path.split("/").pop()!, pluginId: "office", access: "shared", opener: "member", sidecar: null };
  const listeners = new Set<() => void>();
  const requests: HostRequest[] = [];
  const ctx: TestCtx = {
    tab,
    zoom,
    requests,
    listeners,
    host: (async (req: HostRequest) => {
      requests.push(req);
      const value = answer(req);
      if (value instanceof Error) throw value;
      return value;
    }) as TabContext["host"],
    setTitle: vi.fn(),
    startedCommenting: vi.fn(),
    setCommentCount: vi.fn(),
    onChange(l: () => void): Disposable {
      listeners.add(l);
      return { dispose: () => listeners.delete(l) };
    },
    setZoom(z) {
      ctx.zoom = z;
      listeners.forEach((l) => l());
    },
  };
  return ctx;
}

function mockFetch(bytes: Uint8Array | null, status = 200) {
  const fn = vi.fn(async () =>
    bytes ? new Response(bytes.slice().buffer, { status }) : new Response("nope", { status: 404 }),
  );
  vi.stubGlobal("fetch", fn);
  return fn;
}

async function frameIn(host: HTMLElement): Promise<HTMLIFrameElement> {
  await vi.waitFor(() => expect(host.querySelector("iframe")).not.toBeNull());
  return host.querySelector("iframe")!;
}

/** Give the frame a stand-in window: the test plays the frame's side of the protocol. */
function fakeFrameWindow(frame: HTMLIFrameElement) {
  const win = { postMessage: vi.fn() };
  Object.defineProperty(frame, "contentWindow", { configurable: true, get: () => win });
  const say = (data: unknown, source: unknown = win) =>
    window.dispatchEvent(new MessageEvent("message", { data, source: source as Window }));
  return { win, say };
}

let host: HTMLElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  vi.spyOn(console, "warn").mockImplementation(() => {}); // the plugin logs why a load failed
});
afterEach(() => {
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("office plugin: match", () => {
  it.each([
    ["report.docx", "docx"],
    ["macro.DOCM", "docx"],
    ["deck.pptx", "pptx"],
    ["deck.pptm", "pptx"],
    ["data.xlsx", "xlsx"],
    ["data.xlsm", "xlsx"],
    ["legacy.xls", "xlsx"],
    ["calc.ods", "xlsx"],
    ["docs/nested/Q3 Plan.XLSX", "xlsx"],
  ])("takes %s as %s", (path, kind) => {
    expect(officePlugin.match(file(path))).toBe(OFFICE_SCORE);
    expect(officeKind(file(path))).toBe(kind);
  });

  it.each(["old.doc", "old.ppt", "notes.odt", "a.rtf", "a.pdf", "a.md", "docx", ".docx", "dir.docx/readme"])("does not take %s", (path) => {
    expect(officePlugin.match(file(path))).toBe(0);
  });

  it("does not take URLs, plan.md or a new tab", () => {
    expect(officePlugin.match({ kind: "url", url: "https://a.com/report.docx" })).toBe(0);
    expect(officePlugin.match({ kind: "plan" })).toBe(0);
    expect(officePlugin.match({ kind: "new" })).toBe(0);
  });

  it("is a read-only view (no Access modes) and has an icon per type", () => {
    expect(officePlugin.access).toBeUndefined();
    const icons = ["a.docx", "a.pptx", "a.xlsx"].map((p) => officePlugin.icon!(file(p)));
    expect(new Set(icons).size).toBe(3);
    icons.forEach((i) => expect(i).toMatch(/^<svg/));
  });
});

describe("office plugin: file sniffing", () => {
  it("wants a zip for OOXML/ODS and accepts OLE only for .xls", () => {
    expect(looksLike("docx", PK, "docx")).toBe(true);
    expect(looksLike("docx", OLE, "docx")).toBe(false);
    expect(looksLike("xlsx", OLE, "xls")).toBe(true);
    expect(looksLike("xlsx", OLE, "xlsx")).toBe(false);
    expect(looksLike("xlsx", PK, "ods")).toBe(true);
    expect(looksLike("pptx", new Uint8Array([0x50]), "pptx")).toBe(false);
  });
});

describe("office plugin: render", () => {
  it("reads the file through the host, fetches it and builds a sandboxed frame with a strict CSP", async () => {
    const fetchFn = mockFetch(PK);
    const ctx = makeCtx("docs/report.docx");
    const d = officePlugin.render(host, ctx);
    expect(host.textContent).toContain("Loading");
    const frame = await frameIn(host);
    expect(ctx.requests).toEqual([{ op: "file.read", path: "docs/report.docx" }]);
    expect(fetchFn).toHaveBeenCalledWith("https://host.test/file");
    expect(rendererScripts).toHaveBeenCalledWith("docx");

    expect(frame.getAttribute("sandbox")).toBe(FRAME_SANDBOX);
    expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.title).toBe("report.docx");
    const html = frame.srcdoc;
    const nonce = /script-src 'nonce-([^']+)'/.exec(html)?.[1];
    expect(nonce).toBeTruthy();
    expect(html).toMatch(/http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-/);
    expect(html).toContain("connect-src 'none'");
    expect(html).toContain("img-src data: blob:");
    // The CSP comes before any script, and every script carries the nonce.
    expect(html.indexOf("Content-Security-Policy")).toBeLessThan(html.indexOf("<script"));
    const scripts = html.match(/<script[^>]*>/g)!;
    expect(scripts.length).toBe(2); // the (mocked) renderer + the runtime
    scripts.forEach((s) => expect(s).toBe(`<script nonce="${nonce}">`));
    expect(html).toContain("/* renderer for docx */");
    d.dispose();
    expect(host.childNodes.length).toBe(0);
  });

  it("uses a fresh nonce per frame", async () => {
    mockFetch(PK);
    const h2 = document.createElement("div");
    officePlugin.render(host, makeCtx("a.docx"));
    officePlugin.render(h2, makeCtx("b.docx"));
    const [f1, f2] = [await frameIn(host), await frameIn(h2)];
    const n = (f: HTMLIFrameElement) => /'nonce-([^']+)'/.exec(f.srcdoc)?.[1];
    expect(n(f1)).not.toBe(n(f2));
  });

  it("hands the bytes to the frame once it is ready, with the zoom, and follows zoom changes", async () => {
    mockFetch(PK);
    const ctx = makeCtx("data.xlsx", undefined, 1.25);
    officePlugin.render(host, ctx);
    const frame = await frameIn(host);
    const { win, say } = fakeFrameWindow(frame);

    say({ type: MSG.ready }, {}); // not the frame: ignored
    expect(win.postMessage).not.toHaveBeenCalled();
    say({ type: MSG.ready });
    expect(win.postMessage).toHaveBeenCalledTimes(1);
    const [msg, target, transfer] = win.postMessage.mock.calls[0]!;
    expect(msg).toMatchObject({ type: MSG.file, kind: "xlsx", zoom: 1.25 });
    expect(new Uint8Array(msg.bytes as ArrayBuffer).slice(0, 2)).toEqual(new Uint8Array([0x50, 0x4b]));
    expect(target).toBe("*");
    expect(transfer).toEqual([msg.bytes]);
    say({ type: MSG.ready }); // a second ready doesn't resend
    expect(win.postMessage).toHaveBeenCalledTimes(1);

    ctx.setZoom(0.5);
    expect(win.postMessage).toHaveBeenLastCalledWith({ type: MSG.zoom, zoom: 0.5 }, "*");
  });

  it("sends a zoom that changed before the frame was ready inside the file message, and nothing before ready", async () => {
    mockFetch(PK);
    const ctx = makeCtx("deck.pptx", undefined, 1);
    officePlugin.render(host, ctx);
    const { win, say } = fakeFrameWindow(await frameIn(host));
    ctx.setZoom(2); // the frame has not said ready: nothing to send it a zoom message yet
    ctx.setZoom(1.5);
    expect(win.postMessage).not.toHaveBeenCalled();
    say({ type: MSG.ready });
    expect(win.postMessage).toHaveBeenCalledTimes(1);
    expect(win.postMessage.mock.calls[0]![0]).toMatchObject({ type: MSG.file, kind: "pptx", zoom: 1.5 });
    ctx.setZoom(0.75); // from now on the frame is told
    expect(win.postMessage).toHaveBeenLastCalledWith({ type: MSG.zoom, zoom: 0.75 }, "*");
    expect(win.postMessage).toHaveBeenCalledTimes(2);
  });

  it("shows the error state when the frame can't render the file", async () => {
    mockFetch(PK);
    officePlugin.render(host, makeCtx("a.docx"));
    const { say } = fakeFrameWindow(await frameIn(host));
    say({ type: MSG.ready });
    say({ type: MSG.error });
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe(OFFICE_FAILED);
    expect(host.querySelector("iframe")).toBeNull();
  });

  it("gives up with the error state when the frame never reports", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mockFetch(PK);
    officePlugin.render(host, makeCtx("a.docx"));
    await frameIn(host);
    vi.advanceTimersByTime(OFFICE_RENDER_TIMEOUT_MS + 1);
    expect(host.textContent).toBe(OFFICE_FAILED);
  });

  it("keeps the view once rendered (no timeout error later)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mockFetch(PK);
    officePlugin.render(host, makeCtx("a.docx"));
    const { say } = fakeFrameWindow(await frameIn(host));
    say({ type: MSG.ready });
    say({ type: MSG.rendered });
    vi.advanceTimersByTime(OFFICE_RENDER_TIMEOUT_MS * 2);
    expect(host.querySelector("iframe")).not.toBeNull();
  });

  it.each([
    ["the host refuses file.read", () => new Error("denied"), PK, 200],
    ["the host answers without a url", () => ({}), PK, 200],
    ["the fetch fails", undefined, null, 404],
    ["the bytes aren't an Office file", undefined, new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c]), 200],
  ] as const)("shows the error state when %s", async (_name, answer, bytes, status) => {
    mockFetch(bytes as Uint8Array | null, status);
    officePlugin.render(host, makeCtx("a.xlsx", answer as ((r: HostRequest) => unknown) | undefined));
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toBe(OFFICE_FAILED));
  });

  it("shows the error state when the renderers can't load", async () => {
    mockFetch(PK);
    vi.mocked(rendererScripts).mockRejectedValueOnce(new Error("chunk failed"));
    officePlugin.render(host, makeCtx("a.pptx"));
    await vi.waitFor(() => expect(host.textContent).toBe(OFFICE_FAILED));
  });

  it("stops listening and leaves nothing behind once disposed", async () => {
    mockFetch(PK);
    const ctx = makeCtx("a.docx");
    const d = officePlugin.render(host, ctx);
    const frame = await frameIn(host);
    const { win, say } = fakeFrameWindow(frame);
    d.dispose();
    say({ type: MSG.ready });
    expect(win.postMessage).not.toHaveBeenCalled();
    expect(ctx.listeners.size).toBe(0);
    expect(host.childNodes.length).toBe(0);
  });

  // Each step of the load is held until the test lets it go, so "after dispose" is exact, not a wait and a hope.
  it("drops a read that finishes after dispose: no frame, no listener, no zoom watch, no timer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const answer = deferred<{ url: string }>();
    const scripts = deferred<string[]>();
    const body = deferred<ArrayBuffer>();
    const fetchFn = vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: () => body.promise }) as unknown as Response);
    vi.stubGlobal("fetch", fetchFn);
    vi.mocked(rendererScripts).mockImplementationOnce(() => scripts.promise);
    const ctx = makeCtx("a.docx");
    ctx.host = (() => answer.promise) as TabContext["host"];
    const addListener = vi.spyOn(window, "addEventListener");
    const d = officePlugin.render(host, ctx);
    d.dispose();
    answer.resolve({ url: "https://host.test/late" });
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledWith("https://host.test/late")); // the read went on
    body.resolve(PK.slice().buffer);
    scripts.resolve(["/* late renderer */"]);
    await Promise.all([body.promise, scripts.promise]);
    await vi.advanceTimersByTimeAsync(0); // every continuation of the load has now run
    expect(host.querySelector("iframe")).toBeNull();
    expect(host.childNodes.length).toBe(0);
    expect(addListener).not.toHaveBeenCalledWith("message", expect.anything());
    expect(ctx.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not report a failure for a load that fails after dispose", async () => {
    const answer = deferred<{ url: string }>();
    const ctx = makeCtx("a.docx");
    ctx.host = (() => answer.promise) as TabContext["host"];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const d = officePlugin.render(host, ctx);
    d.dispose();
    answer.reject(new Error("denied"));
    await vi.waitFor(() => expect(warn).toHaveBeenCalled()); // logged, but...
    expect(host.childNodes.length).toBe(0); // ...no error notice painted into the disposed tab
  });

  it("with a live frame, a dispose stops the render timeout and ignores a late error message", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mockFetch(PK);
    const ctx = makeCtx("a.docx");
    const d = officePlugin.render(host, ctx);
    const { say } = fakeFrameWindow(await frameIn(host));
    say({ type: MSG.ready });
    expect(vi.getTimerCount()).toBe(1); // the render timeout is running
    d.dispose();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(OFFICE_RENDER_TIMEOUT_MS * 2);
    expect(host.childNodes.length).toBe(0);
    say({ type: MSG.error }); // a message that was already on its way
    say({ type: MSG.rendered });
    expect(host.childNodes.length).toBe(0);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("explains why the renderers could not load, in the console, and shows the error state", async () => {
    mockFetch(PK);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(rendererScripts).mockRejectedValueOnce(new Error("The docx renderer could not be loaded. The Office plugin needs a bundler that resolves \"?raw\" imports (Vite)"));
    officePlugin.render(host, makeCtx("a.docx"));
    await vi.waitFor(() => expect(host.textContent).toBe(OFFICE_FAILED));
    expect(String(warn.mock.calls[0]![1])).toMatch(/\?raw.*Vite/);
  });
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("office plugin: menu", () => {
  it.each([
    ["a.docx", "Open in Google Docs"],
    ["a.xlsm", "Open in Google Sheets"],
    ["a.ods", "Open in Google Sheets"],
    ["a.pptx", "Open in Google Slides"],
  ])("%s offers %s", (path, label) => {
    expect(officePlugin.menu!(makeCtx(path))).toEqual([{ id: OPEN_IN_GOOGLE, label }]);
  });

  it("asks the host for a Google copy and opens it in a new window", async () => {
    const popup = { opener: {} as unknown, location: { href: "about:blank" }, close: vi.fn() };
    const open = vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    const ctx = makeCtx("docs/q3.pptx", (req) => (req.op === "google.open" ? { url: "https://docs.google.com/presentation/d/abc123def456/edit" } : null));
    await officePlugin.onMenu!(OPEN_IN_GOOGLE, ctx);
    expect(ctx.requests).toEqual([{ op: "google.open", path: "docs/q3.pptx" }]);
    expect(open).toHaveBeenCalledWith("about:blank", "_blank"); // opened during the click, before the await
    expect(popup.opener).toBeNull();
    expect(popup.location.href).toBe("https://docs.google.com/presentation/d/abc123def456/edit");
    expect(popup.close).not.toHaveBeenCalled();
  });

  it("falls back to opening the URL directly when the blank window was blocked", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    await officePlugin.onMenu!(OPEN_IN_GOOGLE, makeCtx("a.docx", () => ({ url: "https://docs.google.com/document/d/x/edit" })));
    expect(open).toHaveBeenLastCalledWith("https://docs.google.com/document/d/x/edit", "_blank", "noopener,noreferrer");
  });

  it.each([
    ["the host fails", () => new Error("no drive")],
    ["the host returns a non-http URL", () => ({ url: "javascript:alert(1)" })],
    ["the host returns no URL", () => ({})],
  ])("closes the blank window and rejects when %s", async (_n, answer) => {
    const popup = { opener: null, location: { href: "about:blank" }, close: vi.fn() };
    vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    await expect(officePlugin.onMenu!(OPEN_IN_GOOGLE, makeCtx("a.docx", answer))).rejects.toThrow();
    expect(popup.close).toHaveBeenCalled();
    expect(popup.location.href).toBe("about:blank");
  });

  it("ignores other menu items", async () => {
    const open = vi.spyOn(window, "open");
    const ctx = makeCtx("a.docx");
    await officePlugin.onMenu!("something-else", ctx);
    expect(ctx.requests).toEqual([]);
    expect(open).not.toHaveBeenCalled();
  });
});
