// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// SPDX-License-Identifier: AGPL-3.0-or-later

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { parse, serialize, createReviewBody, type Comment, type WebTarget } from "@inplan/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setApiOverride, type Api, type I18nState, type ViewMode } from "../src/api";
import { EN } from "../src/i18n";
import { createMemoryApi } from "../src/memoryApi";
import { ReviewGate } from "../src/review/ReviewGate";

afterEach(() => {
  cleanup();
  setApiOverride(null);
  delete (window as unknown as { api?: unknown }).api;
});

const target: WebTarget = { tag: "h2", selector: "h2", text: "Balance", box: { x: 0, y: 0, w: 10, h: 10 }, vw: 100, vh: 100 };
const comment: Comment = { id: "cmt-aaaaaa", anchor: "doc", text: "Too small", author: "Me <m@x.y>", date: "2026-12-01T00:00:00Z", resolved: false, target };
const reviewText = (comments: Comment[] = [comment]) => serialize({ body: createReviewBody({ src: "http://localhost:8000/a.html" }), comments });

function open(content: string, path: string, configure?: (api: Api) => void) {
  const s = createMemoryApi({ content, path, settings: { autoResolve: false } });
  const saves: Array<{ content: string; options: { kind: string; cadence: string } }> = [];
  const save = s.api.save.bind(s.api);
  s.api.save = async (c, o) => {
    saves.push({ content: c, options: o });
    return save(c, o);
  };
  configure?.(s.api);
  setApiOverride(s.api);
  render(
    <ReviewGate>
      <div>markdown editor</div>
    </ReviewGate>,
  );
  return { ...s, saves };
}

describe("ReviewGate", () => {
  it("opens the review view for a .review.html document", async () => {
    open(reviewText(), "/w/reviews/a.review.html");
    await waitFor(() => expect(document.querySelector(".ap-review-window")).toBeTruthy());
    expect(screen.queryByText("markdown editor")).toBeNull();
    expect(screen.getByText(/Balance/)).toBeTruthy();
    await waitFor(() => expect(document.querySelector("iframe")?.getAttribute("src")).toBe("http://localhost:8000/a.html")); // framed as is, view only
  });

  it("retries a failed document load without opening the Markdown editor", async () => {
    open(reviewText(), "/w/a.review.html", (api) => {
      const load = api.load;
      api.load = vi.fn(load).mockRejectedValueOnce(new Error("offline"));
    });
    expect(screen.getByRole("status").textContent).toContain("Opening document");
    expect((await screen.findByRole("alert")).textContent).toContain("Could not open this document");
    expect(screen.queryByText("markdown editor")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText(/Balance/);
  });

  it("leaves every other document to the Markdown editor", async () => {
    open("# A plan\n", "/w/plan.md");
    await waitFor(() => expect(screen.getByText("markdown editor")).toBeTruthy());
    expect(document.querySelector(".ap-review-window")).toBeNull();
  });

  it("saves a change as a backup, and Finish turn as a canonical save that locks the view until the agent answers", async () => {
    const s = open(reviewText(), "/w/reviews/a.review.html");
    await waitFor(() => expect(document.querySelector(".ap-review-window")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Resolve" }));
    await waitFor(() => expect(s.saves.length).toBeGreaterThan(0));
    expect(s.saves.at(-1)!.options.kind).toBe("backup");
    expect(parse(s.saves.at(-1)!.content).comments[0]!.resolved).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Finish turn" }));
    await waitFor(() => expect(s.saves.at(-1)!.options.kind).toBe("canonical"));
    expect(screen.getByText("Agent is thinking").getAttribute("role")).toBe("status");
    expect(screen.queryByRole("button", { name: "Reopen" })).toBeNull(); // locked

    act(() => s.agent.externalChange(reviewText([{ ...comment, resolved: true }, { id: "cmt-bbbbbb", parentId: "cmt-aaaaaa", text: "Fixed", author: "Agent <a@b.c>", date: "2026-12-02T00:00:00Z", resolved: false, may_resolve: true }])));
    await waitFor(() => expect(screen.queryByText("Agent is thinking")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: /^Show resolved/ }));
    expect(screen.getByText("Fixed")).toBeTruthy();
  });

  it("explains a damaged review document and recovers on Reload, or when the agent rewrites it", async () => {
    const good = reviewText();
    let content = "<!doctype html><p>broken\n<!--inplan v1\n[{not json\n-->\n";
    const s = open(content, "/w/a.review.html", (api) => {
      const load = api.load;
      api.load = async () => ({ ...await load(), content });
    });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("damaged and could not be read");
    expect(screen.queryByText("markdown editor")).toBeNull();

    content = good; // fixed by hand
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await screen.findByText(/Balance/);
    expect(screen.queryByRole("alert")).toBeNull();

    // And without Reload: the agent's next write replaces a damaged file.
    cleanup();
    content = "<!doctype html><p>broken\n<!--inplan v1\n[{not json\n-->\n";
    const again = open(content, "/w/a.review.html", (api) => {
      const load = api.load;
      api.load = async () => ({ ...await load(), content });
    });
    await screen.findByRole("alert");
    act(() => again.agent.externalChange(good));
    await screen.findByText(/Balance/);
    void s;
  });

  it("translates page errors and the default author when shown, so a locale switch updates them", async () => {
    let state: I18nState;
    const subs = new Set<(s: I18nState) => void>();
    const setLocale = (locale: string) => { state = { ...state, locale }; subs.forEach((cb) => cb(state)); };
    const catalogs = { en: EN, xx: { "review.errFile": "XX-FILE {src}", "review.authorYou": "XX-YOU" } };
    state = { locale: "en", catalogs, available: [{ code: "en", label: "English" }, { code: "xx", label: "XX" }], setLocale };
    (window as unknown as { api: unknown }).api = { i18n: { get: () => state, subscribe: (cb: (s: I18nState) => void) => (subs.add(cb), () => void subs.delete(cb)) } };
    const mine: Comment = { ...comment, author: "You" }; // the stored identity before a profile resolves
    const body = serialize({ body: createReviewBody({ src: "screens/missing.html" }), comments: [mine] });
    const s = open(body, "/w/a.review.html", (api) => { api.reviewPage = async () => null; });
    expect((await screen.findByRole("alert")).textContent).toContain("Could not open the source file: screens/missing.html");
    expect(screen.getByText("You").tagName).toBe("STRONG");

    act(() => setLocale("xx"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("XX-FILE screens/missing.html"));
    expect(screen.getByText("XX-YOU").tagName).toBe("STRONG");

    // Stored as written: a later save keeps the identity, not the translation.
    fireEvent.click(screen.getByRole("button", { name: "Resolve" }));
    await waitFor(() => expect(s.saves.length).toBeGreaterThan(0));
    expect(parse(s.saves.at(-1)!.content).comments[0]!.author).toBe("You");
  });

  describe("when a save fails", () => {
    const failing = (api: Api, fails: { on: boolean }) => {
      const save = api.save.bind(api);
      api.save = async (c, o) => {
        if (fails.on) throw new Error("disk full");
        return save(c, o);
      };
    };

    it("says so, keeps the change, and Retry saves the latest page", async () => {
      const fails = { on: true };
      const s = open(reviewText(), "/w/a.review.html", (api) => failing(api, fails));
      await waitFor(() => expect(document.querySelector(".ap-review-window")).toBeTruthy());
      fireEvent.click(screen.getByRole("button", { name: "Resolve" }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("Couldn't save your comments");
      expect(screen.getByRole("button", { name: "Show resolved (1)" })).toBeTruthy(); // the change is still in the window
      expect(s.saves).toHaveLength(0); // nothing was stored

      fails.on = false;
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      expect(s.saves.at(-1)!.options.kind).toBe("backup");
      expect(parse(s.saves.at(-1)!.content).comments[0]!.resolved).toBe(true);
    });

    it("does not hand the turn to the agent, and offers to try again", async () => {
      const fails = { on: true };
      const s = open(reviewText(), "/w/a.review.html", (api) => failing(api, fails));
      await waitFor(() => expect(document.querySelector(".ap-review-window")).toBeTruthy());
      fireEvent.click(screen.getByRole("button", { name: "Finish turn" }));
      expect((await screen.findByRole("alert")).textContent).toContain("Couldn't hand the turn to the agent");
      expect(screen.queryByText("Agent is thinking")).toBeNull();
      expect(screen.getByRole("button", { name: "Resolve" })).toBeTruthy(); // still editable

      // A later backup cannot clear a failed handoff: the agent still has no turn.
      fails.on = false;
      fireEvent.click(screen.getByRole("button", { name: "Resolve" }));
      await waitFor(() => expect(s.saves.length).toBeGreaterThan(0));
      expect(screen.getByRole("alert").textContent).toContain("hand the turn");

      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await screen.findByText("Agent is thinking");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(s.saves.at(-1)!.options.kind).toBe("canonical");
    });

    it("marks the page unsaved while a save is still pending, then clears it", async () => {
      let finish!: () => void;
      const hold = new Promise<void>((resolve) => { finish = resolve; });
      open(reviewText(), "/w/a.review.html", (api) => {
        const save = api.save.bind(api);
        api.save = async (c, o) => { await hold; return save(c, o); };
      });
      await waitFor(() => expect(document.querySelector(".ap-review-window")).toBeTruthy());
      expect(screen.queryByText("unsaved")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Resolve" }));
      expect(await screen.findByText("unsaved")).toBeTruthy();
      await act(async () => finish());
      await waitFor(() => expect(screen.queryByText("unsaved")).toBeNull());
    });
  });

  it("takes every label from the host's catalog, including the shared thinking indicator", async () => {
    const catalogs = {
      en: EN,
      xx: {
        "review.commentOnElement": "XX-PICK", "review.rail": "XX-RAIL", "review.showResolved": "XX-RESOLVED {n}",
        "review.pausedReason": "XX-PAUSED", "status.thinking": "XX-THINKING", "status.takeBack": "XX-TAKEBACK",
      },
    };
    const state: I18nState = { locale: "xx", catalogs, available: [{ code: "xx", label: "XX" }], setLocale: () => {} };
    (window as unknown as { api: unknown }).api = { i18n: { get: () => state, subscribe: () => () => {} } };
    open(reviewText(), "/w/a.review.html", (api) => {
      const load = api.load;
      api.load = async () => ({ ...await load(), agentTurn: true });
    });
    expect(await screen.findByText("XX-THINKING")).toBeTruthy();
    expect(screen.getByRole("button", { name: "XX-TAKEBACK" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "XX-PICK" })).toBeTruthy();
    expect(screen.getByRole("complementary", { name: "XX-RAIL" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^XX-RESOLVED/ })).toBeTruthy();
    expect(screen.getByText("XX-PAUSED")).toBeTruthy();
    expect(screen.queryByText("Agent is thinking")).toBeNull();
  });

  it("uses the host's page mapping, and its viewer origin enables picking", async () => {
    const s = createMemoryApi({ content: reviewText([]), path: "/w/reviews/a.review.html", settings: { autoResolve: false } });
    s.api.reviewPage = async (src) => ({ url: `http://localhost:6181/?t=x&u=${encodeURIComponent(src)}`, viewerOrigin: "http://localhost:6181" });
    setApiOverride(s.api);
    render(
      <ReviewGate>
        <div />
      </ReviewGate>,
    );
    await waitFor(() => expect(document.querySelector("iframe")?.getAttribute("src")).toContain("localhost:6181"));
    act(() => window.dispatchEvent(new MessageEvent("message", { data: { rw: "comment", op: "ready" }, origin: "http://localhost:6181", source: document.querySelector("iframe")!.contentWindow as MessageEventSource })));
    await waitFor(() => expect((screen.getByRole("button", { name: "Comment on element" }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("passes the host's fallback address on, so a page that fails can be opened without comments", async () => {
    const s = createMemoryApi({ content: reviewText([]), path: "/w/reviews/a.review.html", settings: { autoResolve: false } });
    s.api.reviewPage = async (src) => ({ url: "http://127.0.0.1:6181/x?t=y", viewerOrigin: "http://127.0.0.1:6181", fallbackUrl: src });
    setApiOverride(s.api);
    render(
      <ReviewGate>
        <div />
      </ReviewGate>,
    );
    await waitFor(() => expect(document.querySelector("iframe")?.getAttribute("src")).toContain("127.0.0.1:6181"));
    act(() => void window.dispatchEvent(new MessageEvent("message", { data: { rw: "comment", op: "error", code: "unreachable", message: "down" }, origin: "http://127.0.0.1:6181", source: document.querySelector("iframe")!.contentWindow as MessageEventSource })));
    fireEvent.click(await screen.findByRole("button", { name: "Open without comments" }));
    expect(document.querySelector("iframe")?.getAttribute("src")).toBe("http://localhost:8000/a.html");
  });

  it("restores an agent-owned review lock and lets the member reclaim it", async () => {
    const log = vi.fn(async () => {});
    open(reviewText(), "/w/a.review.html", (api) => {
      const load = api.load;
      api.load = async () => ({ ...await load(), agentTurn: true });
      api.logAction = log;
    });
    expect((await screen.findByText("Agent is thinking")).getAttribute("role")).toBe("status");
    expect(screen.queryByRole("button", { name: "Resolve" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /take back control/i })); // the same wording as the Markdown editor
    expect(screen.getByRole("button", { name: "Resolve" })).toBeTruthy();
    expect(log).toHaveBeenCalledWith("human_reclaimed");
  });

  it.each(["reject", "missing"])("shows loading, then a retry when the host reports %s", async (kind) => {
    let fail!: () => void;
    const request = new Promise<null>((resolve, reject) => { fail = () => kind === "reject" ? reject(new Error("offline")) : resolve(null); });
    const load = vi.fn<NonNullable<Api["reviewPage"]>>().mockReturnValueOnce(request).mockResolvedValue({ url: "http://localhost:8000/retried.html" });
    open(reviewText(), "/w/a.review.html", (api) => { api.reviewPage = load; });
    await screen.findByText("Loading source preview…");
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => fail());
    expect((await screen.findByRole("alert")).textContent).toContain(kind === "reject" ? "Could not prepare" : "Check the address");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(document.querySelector("iframe")?.getAttribute("src")).toContain("retried.html"));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("ignores the old page mapping when the source changes mid-request", async () => {
    let complete!: (value: { url: string }) => void;
    const old = new Promise<{ url: string }>((resolve) => { complete = resolve; });
    const load = vi.fn<NonNullable<Api["reviewPage"]>>().mockReturnValueOnce(old).mockResolvedValue({ url: "http://localhost:8000/new.html" });
    const s = open(reviewText(), "/w/a.review.html", (api) => { api.reviewPage = load; });
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    act(() => s.agent.externalChange(serialize({ body: createReviewBody({ src: "http://localhost:8000/b.html" }), comments: [] })));
    await waitFor(() => expect(document.querySelector("iframe")?.getAttribute("src")).toContain("new.html"));
    await act(async () => complete({ url: "http://localhost:8000/old.html" }));
    expect(document.querySelector("iframe")?.getAttribute("src")).toContain("new.html");
  });

  it("shows what a host's own control asks for, and tells it what the page can have", async () => {
    let view: ViewMode = "read";
    const subs = new Set<() => void>();
    const offer = vi.fn();
    open(reviewText(), "/w/reviews/a.review.html", (api) => {
      api.viewMode = { get: () => view, subscribe: (cb) => { subs.add(cb); return () => subs.delete(cb); }, offer };
    });
    await waitFor(() => expect(document.querySelector("iframe")).toBeTruthy());
    expect(document.querySelector<HTMLElement>(".ap-review-rail")!.hidden).toBe(true);
    expect(offer).toHaveBeenLastCalledWith(["read", "comment"]); // a page framed as is cannot be typed on
    act(() => { view = "comment"; subs.forEach((cb) => cb()); });
    expect(document.querySelector<HTMLElement>(".ap-review-rail")!.hidden).toBe(false);
    cleanup();
    expect(subs.size).toBe(0);
  });

  it("does not need a host that listens to what the page can have", async () => {
    open(reviewText(), "/w/reviews/a.review.html", (api) => { api.viewMode = { get: () => "comment", subscribe: () => () => {} }; });
    await waitFor(() => expect(document.querySelector(".ap-review-rail")).toBeTruthy());
  });
});
