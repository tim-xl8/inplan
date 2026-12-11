// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// SPDX-License-Identifier: AGPL-3.0-or-later

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { parse, serialize, createReviewBody, type Comment, type WebTarget } from "@inplan/core";
import { afterEach, describe, expect, it } from "vitest";
import { setApiOverride } from "../src/api";
import { createMemoryApi } from "../src/memoryApi";
import { ReviewGate } from "../src/review/ReviewGate";

afterEach(() => {
  cleanup();
  setApiOverride(null);
});

const target: WebTarget = { tag: "h2", selector: "h2", text: "Balance", box: { x: 0, y: 0, w: 10, h: 10 }, vw: 100, vh: 100 };
const comment: Comment = { id: "cmt-aaaaaa", anchor: "doc", text: "Too small", author: "Me <m@x.y>", date: "2026-12-01T00:00:00Z", resolved: false, target };
const reviewText = (comments: Comment[] = [comment]) => serialize({ body: createReviewBody({ src: "http://localhost:8000/a.html" }), comments });

function open(content: string, path: string) {
  const s = createMemoryApi({ content, path, settings: { autoResolve: false } });
  const saves: Array<{ content: string; options: { kind: string; cadence: string } }> = [];
  const save = s.api.save.bind(s.api);
  s.api.save = async (c, o) => {
    saves.push({ content: c, options: o });
    return save(c, o);
  };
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
    await waitFor(() => expect(document.querySelector(".ap-review")).toBeTruthy());
    expect(screen.queryByText("markdown editor")).toBeNull();
    expect(screen.getByText(/Balance/)).toBeTruthy();
    await waitFor(() => expect(document.querySelector("iframe")?.getAttribute("src")).toBe("http://localhost:8000/a.html")); // framed as is, view only
  });

  it("leaves every other document to the Markdown editor", async () => {
    open("# A plan\n", "/w/plan.md");
    await waitFor(() => expect(screen.getByText("markdown editor")).toBeTruthy());
    expect(document.querySelector(".ap-review")).toBeNull();
  });

  it("saves a change as a backup, and Finish turn as a canonical save that locks the view until the agent answers", async () => {
    const s = open(reviewText(), "/w/reviews/a.review.html");
    await waitFor(() => expect(document.querySelector(".ap-review")).toBeTruthy());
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
    fireEvent.click(screen.getByLabelText(/Resolved/));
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
    await waitFor(() => expect((screen.getByRole("button", { name: "Comment" }) as HTMLButtonElement).disabled).toBe(false));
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
});
