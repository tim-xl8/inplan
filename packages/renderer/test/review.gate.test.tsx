// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// SPDX-License-Identifier: AGPL-3.0-or-later

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { parse, serialize, createReviewBody, createSidecar, readSidecarMeta, type Comment, type WebTarget } from "@inplan/core";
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

  describe("a sidecar the window can't show, and what the member can do about it", () => {
    const created = "2026-12-01T00:00:00Z";
    const fileSidecar = (path = "docs/a.docx") => createSidecar({ kind: "file", path }, { created });
    // The message itself (the <p>), not the Retry button beside it.
    const alert = async () => (await screen.findByRole("alert")).querySelector("p")?.textContent ?? "";
    const retryButtons = () => screen.queryAllByRole("button", { name: "Retry" });

    it("says the host can't show a file, not that the file is missing, and offers no Retry that can't help", async () => {
      open(fileSidecar(), "/w/docs/a.docx.inplan.md"); // this host has no reviewPage
      const text = await alert();
      expect(text).toBe("This window can't show a.docx itself, so only its comments are here. Open a.docx from the workspace to see it next to them.");
      expect(text).not.toMatch(/Could not open the source file|still exists/);
      expect(retryButtons()).toHaveLength(0);
      expect(document.querySelector("iframe")).toBeNull();
      expect(document.querySelector(".ap-review-rail")).toBeTruthy(); // the comments are still there
    });

    it("says the file may be missing, and retries, when the host can map files but couldn't open this one", async () => {
      const reviewPage = vi.fn<NonNullable<Api["reviewPage"]>>().mockResolvedValueOnce(null).mockResolvedValue({ url: "http://127.0.0.1:6181/x?t=y" });
      open(fileSidecar(), "/w/docs/a.docx.inplan.md", (api) => { api.reviewPage = reviewPage; });
      expect(await alert()).toBe("Could not open the source file: a.docx. Check that it still exists, then try again.");
      fireEvent.click(retryButtons()[0]!);
      await waitFor(() => expect(document.querySelector("iframe")?.getAttribute("src")).toBe("http://127.0.0.1:6181/x?t=y"));
      expect(reviewPage).toHaveBeenCalledTimes(2);
    });

    it("tells a web page's sidecar with no usable address to fix source: in its front matter, with no Retry", async () => {
      const broken = createSidecar({ kind: "url", url: "http://localhost:8000/a.html" }, { created }).replace(/source: .*\n/, "source: not-a-url\n");
      open(broken, "/w/.ap-plan/web/url_localhost_8000_0123456789ab.inplan.md");
      expect(await alert()).toBe("This page's comments have no usable address. Edit source: in the front matter of url_localhost_8000_0123456789ab.inplan.md to an http(s) URL, then reopen it.");
      expect(retryButtons()).toHaveLength(0);
      const missing = createSidecar({ kind: "url", url: "http://localhost:8000/a.html" }, { created }).replace(/source: .*\n/, "");
      cleanup();
      open(missing, "/w/.ap-plan/web/url_localhost_8000_0123456789ab.inplan.md");
      expect(await alert()).toMatch(/have no usable address\. Edit source:/);
    });

    it("tells a file's sidecar with no source to set source: to the file's workspace path, not to a URL", async () => {
      // A file's sidecar falls back to the file beside it; only one with no file name left has no source at all.
      const missing = createSidecar({ kind: "file", path: "docs/a.docx" }, { created }).replace(/source: .*\n/, "");
      open(missing, "/w/docs/.inplan.md");
      expect(await alert()).toBe("This file's comments have no usable source. Set source: in the front matter of .inplan.md to the file's workspace path, then reopen it.");
      expect(retryButtons()).toHaveLength(0);
    });

    it("keeps the legacy wording for a review document with no source", async () => {
      open("# nothing\n\n<!--inplan v1\n[]\n-->\n", "/w/reviews/a.review.html");
      expect(await alert()).toBe("This review has no source. Set a source and reopen the review.");
      expect(retryButtons()).toHaveLength(0);
    });

    it("still offers Retry for a page that is only slow or down", async () => {
      const reviewPage = vi.fn<NonNullable<Api["reviewPage"]>>().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ url: "http://127.0.0.1:6181/x?t=y" });
      open(createSidecar({ kind: "url", url: "http://localhost:8000/a.html" }, { created }), "/w/.ap-plan/web/url_localhost_8000_0123456789ab.inplan.md", (api) => { api.reviewPage = reviewPage; });
      expect(await alert()).toBe("Could not prepare the source preview. Try again.");
      fireEvent.click(retryButtons()[0]!);
      await waitFor(() => expect(document.querySelector("iframe")).toBeTruthy());
    });
  });

  describe("the review header says what it is about and its Access mode", () => {
    const created = "2026-12-01T00:00:00Z";
    const subject = () => document.querySelector(".ap-review-subject");
    const badge = () => document.querySelector<HTMLElement>(".ap-review-access");

    it.each([
      ["shared", "Shared", "You and the agent can both change it"],
      ["agent", "Agent only", "The agent works; you watch and comment"],
      ["user", "User only", "You drive; the agent can look, not act"],
      ["review", "Review", "You comment; the agent can't change it"],
    ] as const)("shows %s as %s, with what it means", async (mode, name, hint) => {
      const text = createSidecar({ kind: "file", path: "docs/a.docx" }, { created }).replace(/access: .*\n/, `access: ${mode}\n`);
      open(text, "/w/docs/a.docx.inplan.md");
      await waitFor(() => expect(badge()).toBeTruthy());
      // The meaning is in the badge's text (hidden parts for screen readers), not only in a hover title.
      expect(badge()!.getAttribute("role")).toBe("note");
      expect(badge()!.textContent).toBe(`Access: ${name}. ${hint}.`);
      expect([...badge()!.querySelectorAll(".ap-visually-hidden")].map((n) => n.textContent)).toEqual(["Access: ", `. ${hint}.`]);
      expect(badge()!.getAttribute("title")).toBe(hint);
    });

    it("names a file by its workspace path and a page by its address, with the full source on hover", async () => {
      open(createSidecar({ kind: "file", path: "docs/a.docx" }, { created }), "/w/docs/a.docx.inplan.md");
      await waitFor(() => expect(subject()).toBeTruthy());
      expect(subject()!.textContent).toBe("docs/a.docx");
      expect(subject()!.getAttribute("title")).toBe("docs/a.docx");
      cleanup();
      const page = createSidecar({ kind: "url", url: "http://localhost:8000/settings/profile?tab=2#top" }, { created, opener: "agent" });
      open(page, "/w/.ap-plan/web/url_localhost_8000_0123456789ab.inplan.md");
      await waitFor(() => expect(subject()).toBeTruthy());
      expect(subject()!.textContent).toBe("localhost:8000/settings/profile");
      expect(subject()!.getAttribute("title")).toBe(readSidecarMeta(page).source); // the source as the sidecar keeps it
      expect(subject()!.getAttribute("title")).toContain("http://localhost:8000/settings/profile?tab=2");
      expect(badge()!.textContent).toBe("Access: Agent only. The agent works; you watch and comment."); // an agent made it
    });

    it("shows no Access when the front matter names none or an unknown one, and nothing for a legacy review document", async () => {
      const none = createSidecar({ kind: "file", path: "docs/a.docx" }, { created }).replace(/access: .*\n/, "");
      open(none, "/w/docs/a.docx.inplan.md");
      await waitFor(() => expect(subject()).toBeTruthy());
      expect(badge()).toBeNull();
      cleanup();
      open(createSidecar({ kind: "file", path: "docs/a.docx" }, { created }).replace(/access: .*\n/, "access: everyone\n"), "/w/docs/a.docx.inplan.md");
      await waitFor(() => expect(subject()).toBeTruthy());
      expect(badge()).toBeNull();
      cleanup();
      open(reviewText(), "/w/reviews/a.review.html");
      await waitFor(() => expect(document.querySelector(".ap-review-window")).toBeTruthy());
      expect(subject()).toBeNull();
      expect(document.querySelector(".ap-review-subject-group")).toBeNull();
    });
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
