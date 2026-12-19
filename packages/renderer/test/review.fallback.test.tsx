// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// SPDX-License-Identifier: AGPL-3.0-or-later

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ParsedDocument, WebTarget } from "@inplan/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PageAdapter, PageError } from "../src/review/adapter";
import { PAGE_LOAD_TIMEOUT_MS, ReviewView } from "../src/review/ReviewView";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const doc: ParsedDocument = { body: "<iframe>", comments: [] };

function adapter(ready: Promise<void> = new Promise(() => {})) {
  const errors = new Set<(e: PageError) => void>();
  const picks = new Set<(t: WebTarget) => void>();
  const a: PageAdapter = {
    setCommentMode: vi.fn(),
    setPins: vi.fn(),
    focus: vi.fn(),
    onPick: (cb) => (picks.add(cb), () => void picks.delete(cb)),
    onPinClick: () => () => {},
    onStates: () => () => {},
    onError: (cb) => (errors.add(cb), () => void errors.delete(cb)),
    ready,
    destroy: vi.fn(),
  };
  return {
    a,
    fail: (message: string) => act(() => errors.forEach((cb) => cb({ code: "unreachable", message }))),
    pick: () => act(() => picks.forEach((cb) => cb({ tag: "h1", selector: "#t", text: "Title", box: { x: 0, y: 0, w: 1, h: 1 }, vw: 1, vh: 1 }))),
  };
}

const view = (a: PageAdapter, fallbackUrl: string | undefined = "http://site.test/page") =>
  render(<ReviewView doc={doc} author="Me" pageUrl="http://127.0.0.1:5000/page?t=x" viewerOrigin="http://127.0.0.1:5000" {...(fallbackUrl ? { fallbackUrl } : {})} onChange={() => {}} createAdapter={() => a} />);

describe("page that fails to load through the proxy", () => {
  it("shows the reason and offers to open the page without comments, view only", () => {
    const { a, fail } = adapter();
    view(a);
    expect(screen.queryByRole("alert")).toBeNull();
    fail("Could not reach http://site.test (ECONNREFUSED).");
    expect(screen.getByRole("alert").textContent).toContain("ECONNREFUSED");
    expect(document.querySelector("iframe")!.getAttribute("src")).toBe("http://127.0.0.1:5000/page?t=x");

    fireEvent.click(screen.getByRole("button", { name: "Open without comments" }));
    expect(document.querySelector("iframe")!.getAttribute("src")).toBe("http://site.test/page");
    expect(screen.getByText(/Viewing only/)).toBeTruthy();
    expect(a.destroy).toHaveBeenCalled(); // the adapter is gone with the page it drove

    fireEvent.click(screen.getByRole("button", { name: "Try again with comments" }));
    expect(document.querySelector("iframe")!.getAttribute("src")).toBe("http://127.0.0.1:5000/page?t=x");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("treats no word from the page in time as a failure, and a ready page as fine", async () => {
    vi.useFakeTimers();
    const { a } = adapter();
    view(a);
    act(() => void vi.advanceTimersByTime(PAGE_LOAD_TIMEOUT_MS + 1));
    expect(screen.getByRole("alert").textContent).toContain("did not load");
    cleanup();

    const ok = adapter(Promise.resolve());
    view(ok.a);
    await act(async () => {
      await Promise.resolve();
    });
    act(() => void vi.advanceTimersByTime(PAGE_LOAD_TIMEOUT_MS + 1));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the current error when a replaced adapter becomes ready", async () => {
    let complete!: () => void;
    const old = adapter(new Promise<void>((resolve) => { complete = resolve; }));
    const next = adapter();
    const node = (page: string, a: PageAdapter) => <ReviewView doc={doc} author="Me" pageUrl={page} onChange={() => {}} createAdapter={() => a} />;
    const mounted = render(node("http://localhost/a", old.a));
    old.fail("old failure");
    mounted.rerender(node("http://localhost/b", next.a));
    expect(screen.queryByRole("alert")).toBeNull();
    next.fail("new failure");
    await act(async () => complete());
    expect(screen.getByRole("alert").textContent).toContain("new failure");
  });

  it("explains when the page never becomes ready for commenting", async () => {
    const { a } = adapter(Promise.reject(new Error("bridge refused")));
    view(a);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole("alert").textContent).toContain("Could not start commenting on this page.");
    expect((screen.getByRole("button", { name: "Comment on element" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("turns commenting off when the page fails after it was ready, and ignores a late pick", async () => {
    const { a, fail, pick } = adapter(Promise.resolve());
    view(a);
    await act(async () => { await Promise.resolve(); });
    expect((screen.getByRole("button", { name: "Comment on element" }) as HTMLButtonElement).disabled).toBe(false);
    fail("the page went away");
    expect(screen.getByRole("alert").textContent).toContain("the page went away");
    expect((screen.getByRole("button", { name: "Comment on element" }) as HTMLButtonElement).disabled).toBe(true);
    pick();
    expect(screen.queryByLabelText("Comment text")).toBeNull();
  });

  it("tells a draft open when the page fails that the comment can still be added", async () => {
    const { a, fail, pick } = adapter(Promise.resolve());
    view(a);
    await act(async () => { await Promise.resolve(); });
    pick();
    fail("the page went away");
    expect(screen.getByLabelText("Comment text")).toBeTruthy();
    expect(screen.getByText(/The page is not loading right now/)).toBeTruthy();
  });

  it("without a fallback address it only explains", () => {
    const { a, fail } = adapter();
    view(a, "");
    fail("nope");
    expect(screen.getByRole("alert").textContent).toContain("nope");
    expect(screen.queryByRole("button", { name: "Open without comments" })).toBeNull();
  });
});

describe("with the real adapter", () => {
  it("the proxy's error page (a message from the viewer origin) turns picking off in the fallback", () => {
    render(<ReviewView doc={doc} author="Me" pageUrl="http://127.0.0.1:5000/p?t=x" viewerOrigin="http://127.0.0.1:5000" fallbackUrl="http://site.test/" onChange={() => {}} />);
    const win = document.querySelector("iframe")!.contentWindow as MessageEventSource;
    act(() => void window.dispatchEvent(new MessageEvent("message", { data: { rw: "comment", op: "ready" }, origin: "http://127.0.0.1:5000", source: win })));
    act(() => void window.dispatchEvent(new MessageEvent("message", { data: { rw: "comment", op: "error", code: "redirect-off-origin", message: "redirects elsewhere" }, origin: "http://127.0.0.1:5000", source: win })));
    expect(screen.getByRole("alert").textContent).toContain("redirects elsewhere");
    fireEvent.click(screen.getByRole("button", { name: "Open without comments" }));
    expect(document.querySelector("iframe")!.getAttribute("src")).toBe("http://site.test/");
    expect((screen.getByRole("button", { name: "Comment on element" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
