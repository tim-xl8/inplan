// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// SPDX-License-Identifier: AGPL-3.0-or-later

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { parse, serialize, createReviewBody, createSidecar, type Comment, type WebTarget } from "@inplan/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setApiOverride, type Api } from "../src/api";
import { createMemoryApi } from "../src/memoryApi";
import { ReviewGate } from "../src/review/ReviewGate";

afterEach(() => {
  cleanup();
  setApiOverride(null);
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

  it("opens the review view for a web page's sidecar (.inplan.md), framing its front matter's URL", async () => {
    const text = serialize({ ...parse(createSidecar({ kind: "url", url: "http://localhost:8000/a.html" }, { created: "2026-12-01T00:00:00Z" })), comments: [comment] });
    open(text, "/w/.ap-plan/web/url_localhost_8000_0123456789ab.inplan.md");
    await waitFor(() => expect(document.querySelector(".ap-review-window")).toBeTruthy());
    expect(screen.queryByText("markdown editor")).toBeNull();
    expect(screen.getByText(/Balance/)).toBeTruthy();
    await waitFor(() => expect(document.querySelector("iframe")?.getAttribute("src")).toBe("http://localhost:8000/a.html"));
  });

  it("asks the host for the file beside a file's sidecar", async () => {
    const asked: string[] = [];
    open(createSidecar({ kind: "file", path: "docs/a.html" }, { created: "2026-12-01T00:00:00Z" }), "/w/docs/a.html.inplan.md", (api) => {
      api.reviewPage = async (src) => {
        asked.push(src);
        return { url: "http://127.0.0.1:6181/x?t=y" };
      };
    });
    await waitFor(() => expect(asked).toEqual(["a.html"]));
    expect(document.querySelector(".ap-review-window")).toBeTruthy();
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
    expect(screen.getByText("Agent is thinking…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reopen" })).toBeNull(); // locked

    act(() => s.agent.externalChange(reviewText([{ ...comment, resolved: true }, { id: "cmt-bbbbbb", parentId: "cmt-aaaaaa", text: "Fixed", author: "Agent <a@b.c>", date: "2026-12-02T00:00:00Z", resolved: false, may_resolve: true }])));
    await waitFor(() => expect(screen.queryByText("Agent is thinking…")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: /^Show resolved/ }));
    expect(screen.getByText("Fixed")).toBeTruthy();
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
    expect((await screen.findByText("Agent is thinking…")).getAttribute("role")).toBe("status");
    expect(screen.queryByRole("button", { name: "Resolve" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Take back control" }));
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
});
