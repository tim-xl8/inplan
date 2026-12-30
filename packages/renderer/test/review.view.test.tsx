// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// SPDX-License-Identifier: AGPL-3.0-or-later

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import type { Comment, ParsedDocument, WebTarget } from "@inplan/core";
import { isWebComment } from "@inplan/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { I18nState } from "../src/api";
import { EN } from "../src/i18n";
import type { PageAdapter } from "../src/review/adapter";
import type { FoundBy } from "../src/review/pins";
import { ReviewView } from "../src/review/ReviewView";

afterEach(cleanup);

const target: WebTarget = { tag: "button", selector: '[data-testid="pay"]', text: "Pay now", box: { x: 8, y: 203, w: 70, h: 21 }, vw: 1280, vh: 762 };
const base = { author: "Me <m@x.y>", resolved: false };
const web = (id: string, text: string, extra: Partial<Comment> = {}): Comment => ({ id, anchor: "doc", text, date: "2026-12-01T00:00:00Z", target, ...base, ...extra });
const doc = (comments: Comment[] = []): ParsedDocument => ({ body: "<iframe>", comments });

function fakeAdapter() {
  const picks = new Set<(t: WebTarget, thumb?: string) => void>();
  const thumbs = new Set<(t: Record<string, string>) => void>();
  const clicks = new Set<(id: string) => void>();
  const states = new Set<(s: Record<string, FoundBy>) => void>();
  const a = {
    setCommentMode: vi.fn(),
    setLabels: vi.fn(),
    setPins: vi.fn(),
    focus: vi.fn(),
    onThumbs: (cb: (t: Record<string, string>) => void) => (thumbs.add(cb), () => void thumbs.delete(cb)),
    onPick: (cb: (t: WebTarget, thumb?: string) => void) => (picks.add(cb), () => void picks.delete(cb)),
    onPinClick: (cb: (id: string) => void) => (clicks.add(cb), () => void clicks.delete(cb)),
    onStates: (cb: (s: Record<string, FoundBy>) => void) => (states.add(cb), () => void states.delete(cb)),
    ready: Promise.resolve(),
    destroy: vi.fn(),
  } satisfies PageAdapter;
  return {
    a,
    pick: (t = target, thumb?: string) => act(() => picks.forEach((cb) => cb(t, thumb))),
    pictures: (t: Record<string, string>) => act(() => thumbs.forEach((cb) => cb(t))),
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
  describe("what a comment on an image, a graphic or a video says it is on", () => {
    const part = { x: 0.2, y: 0.5, w: 0.2, h: 0.2 }; // its middle: 30% across, 60% down
    const png = "data:image/png;base64,AAAA";
    const on = (extra: Partial<WebTarget>): WebTarget => ({ ...target, text: "", selector: "#m", ...extra });
    /** The line that names what the comment is on, with the picture (or ring) before it, for each target. */
    async function lines(targets: WebTarget[], props: Partial<React.ComponentProps<typeof ReviewView>> = {}) {
      const s = setup(targets.map((t, i) => web(`cmt-${i}`, `c${i}`, { target: t })), props);
      await act(() => s.a.ready);
      return { s, read: () => Array.from(s.container.querySelectorAll(".ap-review-target"), (e) => `${e.querySelector(".ap-review-thumb")?.localName ?? "-"} ${e.textContent}`) };
    }

    it.each([
      ["a part of a graphic", on({ tag: "svg", part }), "span the graphic, 30% across and 60% down"],
      ["a part of a canvas", on({ tag: "canvas", part }), "span the graphic, 30% across and 60% down"],
      ["a part of an image", on({ tag: "img", part }), "span the image, 30% across and 60% down"],
      ["the whole of an image", on({ tag: "img", whole: true }), "- the whole image"],
      ["the whole of a video", on({ tag: "video", whole: true }), "- the whole video"],
      ["an image with no part or whole (an older comment)", on({ tag: "img" }), "- <img> #m"],
      ["a whole on something that is not media", on({ tag: "button", text: "Pay", whole: true }), "- <button> “Pay”"],
      ["a part on something that is not media", on({ tag: "p", text: "Hi", part }), "- <p> “Hi”"],
      ["a tag that is an object's own name", JSON.parse('{"tag":"__proto__","selector":"#x","text":"Odd","box":{"x":0,"y":0,"w":9,"h":9},"vw":9,"vh":9,"whole":true}') as WebTarget, "- <__proto__> “Odd”"],
    ])("%s", async (_, t, line) => {
      expect((await lines([t])).read()).toEqual([line]);
    });

    it.each([
      [0, "0:00"], [5, "0:05"], [59.9, "0:59"], [60, "1:00"], [754, "12:34"], [3599.9, "59:59"], [3600, "1:00:00"], [3725.4, "1:02:05"], [36000, "10:00:00"],
    ])("a video at %s seconds is at %s", async (at, clock) => {
      expect((await lines([on({ tag: "video", part, at })])).read()).toEqual([`span the video, 30% across and 60% down at ${clock}`]);
    });

    it.each([
      ["before the left and bottom edges", { x: -0.5, y: 1.2, w: 0.2, h: 0.2 }, "0% across and 100% down"],
      ["past the right edge", { x: 0.95, y: 0.5, w: 0.3, h: 0.1 }, "100% across and 55% down"],
      ["with its middle on an edge", { x: -0.1, y: 0.9, w: 0.2, h: 0.2 }, "0% across and 100% down"],
      ["the whole of it", { x: 0, y: 0, w: 1, h: 1 }, "50% across and 50% down"],
    ])("a circle %s says where its middle is, within the picture", async (_, p, words) => {
      expect((await lines([on({ tag: "svg", part: p })])).read()).toEqual([`span the graphic, ${words}`]);
    });

    it("has the picture of a part or of the whole once the page sends it, and a ring until then", async () => {
      const { s, read } = await lines([on({ tag: "svg", part }), on({ tag: "img", whole: true }), on({ tag: "img" })]);
      expect(read().map((l) => l.split(" ")[0])).toEqual(["span", "-", "-"]); // the whole has no ring: only a picture
      s.pictures({ "cmt-0": png, "cmt-1": png, "cmt-2": png });
      expect(read().map((l) => l.split(" ")[0])).toEqual(["img", "img", "-"]);
      s.pick(on({ tag: "canvas", part }), png);
      expect(read()[0]).toBe("img New comment on the graphic, 30% across and 60% down");
    });

    it("still names them with an adapter that sends no pictures", async () => {
      const fa = fakeAdapter();
      const { onThumbs: _none, ...without } = fa.a;
      const { read } = await lines([on({ tag: "svg", part }), on({ tag: "img", whole: true })], { createAdapter: () => without });
      expect(read()).toEqual(["span the graphic, 30% across and 60% down", "- the whole image"]);
    });
  });

  describe("the words the picker draws on the page", () => {
    const labelsOf = (a: ReturnType<typeof fakeAdapter>["a"]) => a.setLabels.mock.calls.map((c) => c[0]);
    afterEach(() => { delete (window as unknown as { api?: unknown }).api; });

    it("are the catalog's, sent once the page can take them", async () => {
      const s = setup();
      await act(() => s.a.ready);
      expect(labelsOf(s.a)).toEqual([{ smaller: "Smaller circle ([)", larger: "Larger circle (])", wholeImage: "Whole image", wholeGraphic: "Whole graphic", wholeVideo: "Whole video", pin: "Comment {n}" }]);
    });

    it("follow a change of language, with the number's place kept", async () => {
      let state: I18nState;
      const subs = new Set<(s: I18nState) => void>();
      state = { locale: "en", catalogs: { en: EN, xx: { "review.picker.smaller": "XX-SMALL", "review.picker.pin": "XX-PIN {n}", "review.picker.wholeVideo": "XX-VIDEO" } }, available: [], setLocale: () => {} };
      (window as unknown as { api: unknown }).api = { i18n: { get: () => state, subscribe: (cb: (s: I18nState) => void) => (subs.add(cb), () => void subs.delete(cb)) } };
      const s = setup();
      await act(() => s.a.ready);
      act(() => { state = { ...state, locale: "xx" }; subs.forEach((cb) => cb(state)); });
      const last = labelsOf(s.a).at(-1)!;
      expect(last).toMatchObject({ smaller: "XX-SMALL", pin: "XX-PIN {n}", wholeVideo: "XX-VIDEO", larger: "Larger circle (])" }); // what xx lacks is English
      expect(labelsOf(s.a)).toHaveLength(2);
    });

    it("are not sent again by a render that changes nothing", async () => {
      const s = setup();
      await act(() => s.a.ready);
      s.pick();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(labelsOf(s.a)).toHaveLength(1);
    });

    it("are left out for an adapter that cannot take them", async () => {
      const fa = fakeAdapter();
      const { setLabels: _none, ...without } = fa.a;
      render(<ReviewView doc={doc()} author="Me <m@x.y>" pageUrl="http://localhost:6181/?t=x" onChange={vi.fn()} createAdapter={() => without} />);
      await act(() => fa.a.ready);
      expect(fa.a.setLabels).not.toHaveBeenCalled();
    });
  });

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
    expect(screen.getByText("Show detached (1)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Show detached/ }));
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
    fireEvent.click(screen.getByRole("button", { name: "Delete thread 1" }));
    expect(screen.getByText("Delete this thread and all its replies?")).toBeTruthy();
    expect(s.onChange).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(s.onChange).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Delete thread 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, delete thread" }));
    expect((s.onChange.mock.calls[2]![0] as ParsedDocument).comments).toHaveLength(0);
  });

  it("sends a reply with Ctrl/Cmd+Enter only, not plain Enter or during IME composition", () => {
    const s = setup([web("cmt-aaaaaa", "one")]);
    const input = screen.getByLabelText("Reply to comment 1");
    expect(input.getAttribute("placeholder")).toContain("Ctrl+Enter");
    fireEvent.change(input, { target: { value: "on it" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true, isComposing: true });
    expect(s.onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    expect((s.onChange.mock.calls[0]![0] as ParsedDocument).comments.at(-1)).toMatchObject({ parentId: "cmt-aaaaaa", text: "on it" });
  });

  it("does not add a whitespace draft, or one confirmed during IME composition", () => {
    const s = setup();
    s.pick();
    const input = screen.getByLabelText("Comment text");
    fireEvent.change(input, { target: { value: "   " } });
    expect((screen.getByRole("button", { name: "Add comment" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    fireEvent.change(input, { target: { value: "한글" } });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true, isComposing: true });
    expect(s.onChange).not.toHaveBeenCalled();
    expect(screen.getByLabelText<HTMLTextAreaElement>("Comment text").value).toBe("한글");
  });

  it("keeps a draft visible but locked while the agent has the turn, and ignores picks then", () => {
    const s = setup();
    s.pick();
    fireEvent.change(screen.getByLabelText("Comment text"), { target: { value: "half written" } });
    s.rerender(<ReviewView doc={doc()} author="Me <m@x.y>" pageUrl="http://localhost:6181/?t=x" onChange={s.onChange} createAdapter={() => s.a} readOnly />);
    const input = screen.getByLabelText<HTMLTextAreaElement>("Comment text");
    expect(input.value).toBe("half written");
    expect(input.readOnly).toBe(true);
    expect(screen.getByText(/Your draft is kept/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Add comment" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    s.pick({ ...target, text: "Other" });
    expect(screen.getByText(/New comment on/).textContent).toContain("Pay now");
    expect(s.onChange).not.toHaveBeenCalled();
    s.rerender(<ReviewView doc={doc()} author="Me <m@x.y>" pageUrl="http://localhost:6181/?t=x" onChange={s.onChange} createAdapter={() => s.a} />);
    expect(screen.getByLabelText<HTMLTextAreaElement>("Comment text").readOnly).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Add comment" }));
    expect((s.onChange.mock.calls[0]![0] as ParsedDocument).comments[0]).toMatchObject({ text: "half written" });
  });

  it("moves a typed draft to a newly picked element instead of dropping the text", () => {
    const s = setup();
    s.pick();
    fireEvent.change(screen.getByLabelText("Comment text"), { target: { value: "keep me" } });
    s.pick({ ...target, text: "Cancel order" });
    expect(screen.getByText(/New comment on/).textContent).toContain("Cancel order");
    expect(screen.getByLabelText<HTMLTextAreaElement>("Comment text").value).toBe("keep me");
  });

  it("cancels a delete with Escape without changing anything, and names the button by its visible text", () => {
    const s = setup([web("cmt-aaaaaa", "one")]);
    const del = screen.getByRole("button", { name: "Delete thread 1" });
    expect(del.textContent).toBe("Delete thread");
    fireEvent.click(del);
    fireEvent.keyDown(screen.getByRole("button", { name: "Cancel" }), { key: "Escape" });
    expect(screen.queryByText("Delete this thread and all its replies?")).toBeNull();
    expect(document.activeElement).toBe(del);
    expect(s.onChange).not.toHaveBeenCalled();
  });

  it("moves focus to the next card after a delete, and to the rail when none is left", () => {
    const fa = fakeAdapter();
    function Harness() {
      const [d, setD] = useState(doc([web("cmt-aaaaaa", "one"), web("cmt-bbbbbb", "two")]));
      return <ReviewView doc={d} author="Me <m@x.y>" pageUrl="http://localhost:6181/?t=x" onChange={setD} createAdapter={() => fa.a} />;
    }
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Delete thread 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, delete thread" }));
    expect(document.activeElement?.closest("[data-comment-id]")?.getAttribute("data-comment-id")).toBe("cmt-bbbbbb");
    fireEvent.click(screen.getByRole("button", { name: "Delete thread 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, delete thread" }));
    expect(document.activeElement).toBe(screen.getByRole("complementary", { name: "Comments" }));
  });

  it("drops the pending focus move when the host does not apply a delete", () => {
    const fa = fakeAdapter();
    let setD!: (d: ParsedDocument) => void;
    function Harness() {
      const [d, set] = useState(doc([web("cmt-aaaaaa", "one"), web("cmt-bbbbbb", "two")]));
      setD = set;
      return <ReviewView doc={d} author="Me <m@x.y>" pageUrl="http://localhost:6181/?t=x" onChange={() => {}} createAdapter={() => fa.a} />;
    }
    render(<Harness />);
    const reply = screen.getByLabelText("Reply to comment 2");
    fireEvent.click(screen.getByRole("button", { name: "Delete thread 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, delete thread" })); // ignored by the host
    reply.focus();
    act(() => setD(doc([web("cmt-aaaaaa", "one, edited by the agent"), web("cmt-bbbbbb", "two")])));
    expect(document.activeElement).toBe(reply);
  });

  it("drops an open delete confirmation when the agent takes the turn, so it does not come back", () => {
    const s = setup([web("cmt-aaaaaa", "one")]);
    fireEvent.click(screen.getByRole("button", { name: "Delete thread 1" }));
    expect(screen.getByText("Delete this thread and all its replies?")).toBeTruthy();
    const view = (readOnly: boolean) => <ReviewView doc={doc([web("cmt-aaaaaa", "one")])} author="Me <m@x.y>" pageUrl="http://localhost:6181/?t=x" onChange={s.onChange} createAdapter={() => s.a} readOnly={readOnly} />;
    s.rerender(view(true));
    s.rerender(view(false));
    expect(screen.queryByText("Delete this thread and all its replies?")).toBeNull();
    expect(screen.getByRole("button", { name: "Delete thread 1" }).getAttribute("aria-expanded")).toBe("false");
    expect(s.onChange).not.toHaveBeenCalled();
  });

  it("keeps a thread with an open delete confirmation listed when a filter would now hide it", () => {
    const s = setup([web("cmt-aaaaaa", "one")]);
    fireEvent.click(screen.getByRole("button", { name: "Delete thread 1" }));
    s.report({ "cmt-aaaaaa": "none" }); // its element went missing while Show detached is off
    expect(screen.getByText("Delete this thread and all its replies?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(document.querySelector('[data-comment-id="cmt-aaaaaa"]')).toBeNull(); // now the filter applies
    expect(s.onChange).not.toHaveBeenCalled();
  });

  it("counts on each filter toggle what turning it on would show", () => {
    const s = setup([web("cmt-aaaaaa", "gone and done", { resolved: true })]);
    s.report({ "cmt-aaaaaa": "none" });
    expect(screen.getByRole("button", { name: "Show detached (0)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show resolved (0)" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Show resolved/ }));
    expect(screen.getByRole("button", { name: "Show detached (1)" }).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: /^Show detached/ }));
    expect(screen.getByRole("button", { name: "Show resolved (1)" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText(/gone and done/)).toBeTruthy();
  });

  it("shows an email-only author instead of a blank name, and the full target on hover", () => {
    setup([web("cmt-aaaaaa", "one", { author: "<a@b.c>" }), web("cmt-bbbbbb", "two", { author: "Kim <k@x.y>" })]);
    expect(screen.getByText("a@b.c").tagName).toBe("STRONG");
    expect(screen.getByText("Kim").tagName).toBe("STRONG");
    const head = document.querySelector('[data-comment-id="cmt-aaaaaa"] .ap-review-target')!;
    expect(head.getAttribute("title")).toBe('<button> “Pay now” · [data-testid="pay"]');
  });

  it("announces hint changes politely", () => {
    setup();
    const hint = document.querySelector(".ap-review-hint")!;
    expect(hint.getAttribute("aria-live")).toBe("polite");
    expect(hint.textContent).toBe("Waiting for the page to load.");
  });

  it("explains when existing comments are hidden by filters", () => {
    setup([web("cmt-aaaaaa", "done", { resolved: true })]);
    expect(screen.getByText("No comments match these filters. 1 hidden.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Show resolved/ }));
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
