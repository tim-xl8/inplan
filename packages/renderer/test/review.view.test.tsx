// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// SPDX-License-Identifier: AGPL-3.0-or-later

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { Comment, ParsedDocument, WebTarget } from "@inplan/core";
import { isWebComment } from "@inplan/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PageAdapter } from "../src/review/adapter";
import type { FoundBy } from "../src/review/pins";
import { ReviewView } from "../src/review/ReviewView";

afterEach(cleanup);

const target: WebTarget = { tag: "button", selector: '[data-testid="pay"]', text: "Pay now", box: { x: 8, y: 203, w: 70, h: 21 }, vw: 1280, vh: 762 };
const base = { author: "Me <m@x.y>", resolved: false };
const web = (id: string, text: string, extra: Partial<Comment> = {}): Comment => ({ id, anchor: "doc", text, date: "2026-12-01T00:00:00Z", target, ...base, ...extra });
const doc = (comments: Comment[] = []): ParsedDocument => ({ body: "<iframe>", comments });

function fakeAdapter() {
  const picks = new Set<(t: WebTarget) => void>();
  const clicks = new Set<(id: string) => void>();
  const states = new Set<(s: Record<string, FoundBy>) => void>();
  const a = {
    setCommentMode: vi.fn(),
    setPins: vi.fn(),
    focus: vi.fn(),
    onPick: (cb: (t: WebTarget) => void) => (picks.add(cb), () => void picks.delete(cb)),
    onPinClick: (cb: (id: string) => void) => (clicks.add(cb), () => void clicks.delete(cb)),
    onStates: (cb: (s: Record<string, FoundBy>) => void) => (states.add(cb), () => void states.delete(cb)),
    ready: Promise.resolve(),
    destroy: vi.fn(),
  } satisfies PageAdapter;
  return {
    a,
    pick: (t = target) => act(() => picks.forEach((cb) => cb(t))),
    pinClick: (id: string) => act(() => clicks.forEach((cb) => cb(id))),
    report: (s: Record<string, FoundBy>) => act(() => states.forEach((cb) => cb(s))),
  };
}

function setup(comments: Comment[] = [], props: Partial<React.ComponentProps<typeof ReviewView>> = {}) {
  const fa = fakeAdapter();
  const onChange = vi.fn();
  const utils = render(<ReviewView doc={doc(comments)} author="Me <m@x.y>" pageUrl="http://localhost:6181/?t=x" onChange={onChange} createAdapter={() => fa.a} {...props} />);
  return { ...fa, onChange, ...utils };
}

describe("ReviewView", () => {
  it("keeps the button name stable, cancels picking on Escape, and opens the composer on a pick", async () => {
    const s = setup();
    await act(() => s.a.ready);
    const toggle = screen.getByRole("button", { name: "Comment on element" });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Comment on element" }));
    expect(s.a.setCommentMode).toHaveBeenLastCalledWith(true);
    s.pick();
    expect(s.a.setCommentMode).toHaveBeenLastCalledWith(false);
    expect(screen.getByText(/New comment on/).textContent).toContain("Pay now");
  });

  it("saves the comment as a document-level comment carrying the target", () => {
    const s = setup();
    s.pick();
    fireEvent.change(screen.getByLabelText("Comment text"), { target: { value: "Make it bigger" } });
    fireEvent.click(screen.getByRole("button", { name: "Add comment" }));
    const saved = s.onChange.mock.calls[0]![0] as ParsedDocument;
    expect(saved.comments).toHaveLength(1);
    expect(isWebComment(saved.comments[0]!)).toBe(true);
    expect(saved.comments[0]).toMatchObject({ anchor: "doc", text: "Make it bigger", author: "Me <m@x.y>", target });
    expect(screen.queryByLabelText("Comment text")).toBeNull();
  });

  it("does not save an empty comment, and cancel drops the draft", () => {
    const s = setup();
    s.pick();
    expect((screen.getByRole("button", { name: "Add comment" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Comment text")).toBeNull();
    expect(s.onChange).not.toHaveBeenCalled();
  });

  it("keeps a typed draft on Escape but dismisses an empty draft", () => {
    const s = setup();
    s.pick();
    const input = screen.getByLabelText<HTMLTextAreaElement>("Comment text");
    fireEvent.change(input, { target: { value: "Keep this draft" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("Keep this draft");
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByLabelText("Comment text")).toBeNull();
    expect(s.onChange).not.toHaveBeenCalled();
  });

  it("sends the open threads to the page as pins, and marks the active one when a pin is clicked", () => {
    const s = setup([web("cmt-aaaaaa", "one"), web("cmt-bbbbbb", "two", { resolved: true })]);
    const pins = s.a.setPins.mock.calls.at(-1)![0] as Array<{ id: string; n: number }>;
    expect(pins.map((p) => [p.id, p.n])).toEqual([["cmt-aaaaaa", 1]]);
    s.pinClick("cmt-aaaaaa");
    expect(document.querySelector('[data-comment-id="cmt-aaaaaa"]')!.className).toContain("active");
    expect((s.a.setPins.mock.calls.at(-1)![0] as Array<{ active?: boolean }>)[0]!.active).toBe(true);
  });

  it("scrolls the page to a comment's element when its card is chosen", () => {
    const s = setup([web("cmt-aaaaaa", "one")]);
    fireEvent.click(within(document.querySelector('[data-comment-id="cmt-aaaaaa"]') as HTMLElement).getByText(/Pay now/));
    expect(s.a.focus).toHaveBeenCalledWith("cmt-aaaaaa");
  });

  it("hides a detached comment until the toggle is on, then shows it badged", () => {
    const s = setup([web("cmt-aaaaaa", "one"), web("cmt-bbbbbb", "two")]);
    s.report({ "cmt-aaaaaa": "selector", "cmt-bbbbbb": "none" });
    expect(document.querySelector('[data-comment-id="cmt-bbbbbb"]')).toBeNull();
    expect(screen.getByText("Detached (1)")).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/Detached/));
    const card = document.querySelector('[data-comment-id="cmt-bbbbbb"]') as HTMLElement;
    expect(card.className).toContain("dangling");
    expect(within(card).getByText("Detached")).toBeTruthy();
  });

  it("keeps a detached comment in the document, and tells the page about it so a returning element is noticed", () => {
    const s = setup([web("cmt-bbbbbb", "two")]);
    s.report({ "cmt-bbbbbb": "none" });
    expect(s.onChange).not.toHaveBeenCalled();
    expect((s.a.setPins.mock.calls.at(-1)![0] as unknown[]).length).toBe(1);
    s.report({ "cmt-bbbbbb": "selector" });
    expect(document.querySelector('[data-comment-id="cmt-bbbbbb"]')).toBeTruthy();
  });

  it("does not send the pins again when the page repeats the states it already reported", () => {
    const s = setup([web("cmt-aaaaaa", "one")]);
    s.report({ "cmt-aaaaaa": "selector" });
    const calls = s.a.setPins.mock.calls.length;
    s.report({ "cmt-aaaaaa": "selector" });
    s.report({ "cmt-aaaaaa": "selector" });
    expect(s.a.setPins.mock.calls.length).toBe(calls);
  });

  it("notes when a comment was found by its text", () => {
    const s = setup([web("cmt-aaaaaa", "one")]);
    s.report({ "cmt-aaaaaa": "text" });
    expect(screen.getByText("Found by text")).toBeTruthy();
  });

  it("replies, resolves and deletes through onChange", () => {
    const s = setup([web("cmt-aaaaaa", "one")]);
    const input = screen.getByLabelText("Reply to comment 1");
    fireEvent.change(input, { target: { value: "on it" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(s.onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    expect((s.onChange.mock.calls[0]![0] as ParsedDocument).comments.at(-1)).toMatchObject({ parentId: "cmt-aaaaaa", text: "on it" });
    fireEvent.click(screen.getByRole("button", { name: "Resolve" }));
    expect((s.onChange.mock.calls[1]![0] as ParsedDocument).comments[0]!.resolved).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Delete comment 1" }));
    expect(screen.getByText("Delete this thread and all its replies?")).toBeTruthy();
    expect(s.onChange).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(s.onChange).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Delete comment 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete thread" }));
    expect((s.onChange.mock.calls[2]![0] as ParsedDocument).comments).toHaveLength(0);
  });

  it("explains when existing comments are hidden by filters", () => {
    setup([web("cmt-aaaaaa", "done", { resolved: true })]);
    expect(screen.getByText("No comments match these filters. 1 hidden.")).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/Resolved/));
    expect(screen.getByText(/done/)).toBeTruthy();
  });

  it("shows the agent's resolve suggestion", () => {
    setup([web("cmt-aaaaaa", "one"), { id: "cmt-eeeeee", parentId: "cmt-aaaaaa", text: "done", date: "2026-12-02T00:00:00Z", may_resolve: true, ...base, author: "Agent <a@b.c>" }]);
    expect(screen.getByText("Agent suggests resolving")).toBeTruthy();
  });

  it("cannot pick or change anything when read only", () => {
    setup([web("cmt-aaaaaa", "one")], { readOnly: true });
    expect((screen.getByRole("button", { name: "Comment on element" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Resolve" })).toBeNull();
  });

  it("is view only when the host cannot pick, and says so", () => {
    render(<ReviewView doc={doc()} author="a" pageUrl="https://example.com/" onChange={() => {}} />);
    expect((screen.getByRole("button", { name: "Comment on element" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/cannot pick elements/)).toBeTruthy();
  });

  it("tears the adapter down on unmount", () => {
    const s = setup();
    s.unmount();
    expect(s.a.destroy).toHaveBeenCalled();
  });
});
