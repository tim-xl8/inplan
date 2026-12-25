// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Typing on a reviewed web page: the messages with the viewer, how an edit becomes a comment, and what the window shows
// in each of a host's views.

import { parse, serialize, type ParsedDocument, type WebTarget } from "@inplan/core";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ViewMode } from "../src/api";
import { addReply } from "../src/docOps";
import { createPageEditor, editText, pageEdits, withEdit, type PageEdit } from "../src/review/pageEditor";
import type { PageAdapter } from "../src/review/adapter";
import { ReviewView } from "../src/review/ReviewView";

const target: WebTarget = { tag: "p", selector: "#lead", text: "Old words", box: { x: 0, y: 0, w: 1, h: 1 }, vw: 1, vh: 1 };
const empty: ParsedDocument = { body: '<iframe data-inplan-src="https://x.test/"></iframe>\n', comments: [], version: 1 };
afterEach(cleanup);

describe("an edit as a comment", () => {
  it("says what to change in words, and as HTML when more than words changed", () => {
    expect(editText("Old words", "New words")).toBe("Change “Old words” to “New words”");
    expect(editText("Old <b>words</b>", "New <b>words</b>")).toBe("Change “Old words” to “New words”");
    expect(editText("Old words", "Old <b>words</b>")).toBe("Change how this text is written: “Old words”\nAs HTML: Old <b>words</b>");
    expect(editText("Old words", "New <b>words</b>")).toBe("Change “Old words” to “New words”\nAs HTML: New <b>words</b>");
    expect(editText("Old", "")).toBe("Remove this text: “Old”");
    expect(editText('<img data-picture="0" alt="Logo"> Us', '<img data-picture="0" alt="Logo"> We')).toBe("Change “[picture: Logo] Us” to “[picture: Logo] We”");
    expect(editText("a &lt;b&gt;", "a<br>&lt;b&gt;")).toBe("Change “a <b>” to “a\n<b>”\nAs HTML: a<br>&lt;b&gt;");
  });

  it("is one comment for each element, kept in the document, and gone when the text is as it was", () => {
    const one = withEdit(empty, { target, before: "Old words", after: "New words" }, "Kim");
    expect(one.comments).toMatchObject([{ author: "Kim", anchor: "doc", text: "Change “Old words” to “New words”", target: { selector: "#lead", edit: { before: "Old words", after: "New words" } } }]);
    const read = parse(serialize(one));
    expect(pageEdits(read)).toEqual([{ id: one.comments[0]!.id, target: one.comments[0]!.target, before: "Old words", after: "New words" }]);
    const again = withEdit(read, { target, before: "Old words", after: "Newer" }, "Kim");
    expect(again.comments).toHaveLength(1);
    expect(again.comments[0]).toMatchObject({ id: one.comments[0]!.id, text: "Change “Old words” to “Newer”", target: { edit: { after: "Newer" } } });
    expect(withEdit(again, { target: { ...target, f: "frame" }, before: "Old words", after: "x" }, "Kim").comments).toHaveLength(2); // the same selector in another frame
    expect(withEdit(again, { target, before: "Old words", after: "Old words" }, "Kim").comments).toEqual([]);
    expect(withEdit(empty, { target, before: "a", after: "a" }, "Kim")).toBe(empty);
  });

  it("is another comment for the same place on another page, whose words are not the same", () => {
    const one = withEdit(empty, { target, before: "Home", after: "Start" }, "Kim");
    const two = withEdit(one, { target, before: "About", after: "Who we are" }, "Kim");
    expect(two.comments.map((c) => c.text)).toEqual(["Change “Home” to “Start”", "Change “About” to “Who we are”"]);
    expect(withEdit(two, { target, before: "Home", after: "Home" }, "Kim").comments).toEqual([two.comments[1]]);
  });

  it("asks to remove what is typed away, and names a picture where there are no words", () => {
    expect(editText("Old", "  ")).toBe("Remove this text: “Old”");
    expect(editText('<img data-picture="0" alt="Logo">', "Us")).toBe("Change “[picture: Logo]” to “Us”\nAs HTML: Us");
    expect(editText('<img data-picture="0">', "")).toBe("Remove this text: “[picture]”\nAs HTML: ");
  });

  it("starts a new comment on an element whose edit is resolved", () => {
    const one = withEdit(empty, { target, before: "a", after: "b" }, "Kim");
    const resolved = { ...one, comments: one.comments.map((c) => ({ ...c, resolved: true })) };
    const next = withEdit(resolved, { target, before: "b", after: "c" }, "Kim");
    expect(next.comments[0]).toEqual(resolved.comments[0]);
    expect(next.comments[1]).toMatchObject({ resolved: false, text: "Change “b” to “c”" });
    expect(pageEdits(next).map((e) => e.after)).toEqual(["c"]);
  });

  it("keeps a conversation when its edit is undone, and leaves a resolved one alone", () => {
    const one = withEdit(empty, { target, before: "a", after: "b" }, "Kim");
    const answered = addReply(one, one.comments[0]!.id, "Why?", "Agent").doc;
    const undone = withEdit(answered, { target, before: "a", after: "a" }, "Kim");
    expect(undone.comments.map((c) => [c.text, c.resolved])).toEqual([["Change “a” to “b”", true], ["Why?", false]]);
    expect(pageEdits(undone)).toEqual([]);
    expect(withEdit(undone, { target, before: "a", after: "c" }, "Kim").comments).toHaveLength(3);
  });
});

describe("the messages with the viewer", () => {
  it("sends nothing to one that cannot edit; says it all again to one that starts over", () => {
    const send = vi.fn();
    const { editor, receive } = createPageEditor(send);
    const can = vi.fn();
    editor.onCan(can);
    const edits: PageEdit[] = [{ id: "e", target, before: "a", after: "b" }];
    editor.set(true);
    editor.show(edits);
    editor.run({ name: "bold" });
    editor.write("x");
    expect(receive({ op: "ready" })).toBe(false); // the adapter's too
    expect(send).not.toHaveBeenCalled();
    receive({ op: "ready", can: ["edit"] });
    const all = [[{ op: "edits", edits }], [{ op: "edit", on: true }]];
    expect(send.mock.calls).toEqual(all);
    expect(can.mock.calls).toEqual([[false], [false], [true]]);
    receive({ op: "mode", on: false });
    expect(send.mock.calls).toEqual([...all, ...all]);
    send.mockClear();
    editor.set(true); // as it is
    editor.run({ name: "link", href: "https://x.test" });
    editor.run({ name: "focus" });
    editor.write("<b>x</b>");
    expect(send.mock.calls).toEqual([[{ op: "format", name: "link", href: "https://x.test" }], [{ op: "edit-html", html: "<b>x</b>" }]]);
  });

  it("takes only well-formed ones", () => {
    const { editor, receive } = createPageEditor(() => {});
    const open = vi.fn(), edited = vi.fn(), miss = vi.fn();
    editor.onOpen(open);
    editor.onEdited(edited);
    editor.onMiss(miss);
    expect(receive({ op: "edit-open", target: {}, html: "x" })).toBe(false);
    expect(receive({ op: "edited", target, before: "a" })).toBe(false);
    expect(receive({ op: "pick", target })).toBe(false);
    receive({ op: "edit-open", target, html: "x" });
    receive({ op: "edited", target, before: "a", after: "b" });
    receive({ op: "edit-close" });
    receive({ op: "edit-miss" });
    expect(open.mock.calls).toEqual([[{ target, html: "x" }], [null]]);
    expect(edited.mock.calls).toEqual([[{ target, before: "a", after: "b" }]]);
    expect(miss).toHaveBeenCalledTimes(1);
  });
});

describe("the review window in a host's views", () => {
  let sent: Record<string, unknown>[];
  let receive: (m: Record<string, unknown>) => void;
  let doc: ParsedDocument;
  let show: (view: ViewMode | null, more?: { readOnly?: boolean }) => void;
  const views = vi.fn();
  const pins = vi.fn();
  const picking = vi.fn();
  let settling: () => Promise<void>;
  const finished = vi.fn();
  beforeEach(() => { sent = []; views.mockClear(); pins.mockClear(); finished.mockClear(); });

  function open(view: ViewMode | null, can: string[] | undefined, start = empty) {
    const typing = createPageEditor((m) => sent.push(m));
    receive = (m) => act(() => void typing.receive(m));
    const off = () => () => {};
    const adapter = { setCommentMode: picking, setPins: pins, focus: vi.fn(), onPick: off, onPinClick: off, onStates: off, editor: typing.editor, ready: Promise.resolve(), destroy() {} } as unknown as PageAdapter;
    const createAdapter = () => adapter;
    function Host(p: { view: ViewMode | null; readOnly?: boolean }) {
      const [value, setValue] = useState(start);
      doc = value;
      return <ReviewView doc={value} author="Kim" pageUrl="about:blank" createAdapter={createAdapter} onChange={setValue} onFinishTurn={() => finished(value.comments.map((c) => c.text))} view={p.view} onViews={views} onSettle={(settle) => { settling = settle; return () => {}; }} readOnly={p.readOnly === true} />;
    }
    const r = render(<Host view={view} />);
    show = (next, more = {}) => r.rerender(<Host view={next} {...more} />);
    receive({ op: "ready", ...(can ? { can } : {}) });
  }
  const last = (op: string) => sent.filter((m) => m.op === op).at(-1);
  const rail = () => screen.queryByRole("complementary", { name: /comments/i });
  const pane = () => screen.queryByRole("textbox", { name: /HTML of the part/ }) as HTMLTextAreaElement | null;
  const said = () => within(screen.getByRole("toolbar", { name: "Format the text" })).getByRole("status").textContent;
  const bars = () => screen.queryAllByRole("toolbar").length;

  it("read: the page alone, as it is", () => {
    open("read", ["edit"], withEdit(empty, { target, before: "a", after: "b" }, "Kim"));
    expect(bars()).toBe(0);
    expect(rail()).toBeNull();
    expect(pins).toHaveBeenLastCalledWith([]);
    expect(last("edits")).toEqual({ op: "edits", edits: [] });
    show("comment");
    expect(rail()).toBeTruthy();
    expect(pins.mock.lastCall![0]).toHaveLength(1);
    expect(last("edits")!.edits).toHaveLength(1);
    expect(last("edit")).toEqual({ op: "edit", on: false });
  });

  it("edit: what is typed on the page becomes a comment beside it", () => {
    open("edit", ["edit"]);
    expect(views).toHaveBeenLastCalledWith(["read", "comment", "edit", "source"]);
    expect(last("edit")).toEqual({ op: "edit", on: true });
    expect(said()).toContain("the website is not changed");
    expect((screen.getByRole("button", { name: "Bold" }) as HTMLButtonElement).disabled).toBe(true);
    receive({ op: "edit-miss" });
    expect(said()).toContain("no text to edit there");
    receive({ op: "edit-open", target, html: "Old words" });
    expect(said()).toContain("Esc"); // no longer about the click that missed
    fireEvent.click(screen.getByRole("button", { name: "Link" }));
    expect((screen.getByRole("button", { name: "Remove link" }) as HTMLButtonElement).disabled).toBe(true);
    receive({ op: "edited", target, before: "Old words", after: 'Old <a href="/x">words</a>' });
    expect((screen.getByRole("button", { name: "Remove link" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Link" }));
    fireEvent.click(screen.getByRole("button", { name: "Bold" }));
    expect(last("format")).toEqual({ op: "format", name: "bold" });
    receive({ op: "edited", target, before: "Old words", after: "New words" });
    expect(rail()!.textContent).toContain("Change “Old words” to “New words”");
    expect(last("edits")!.edits).toMatchObject([{ before: "Old words", after: "New words" }]);
    receive({ op: "edited", target, before: "Old words", after: "Old words" });
    expect(doc.comments).toEqual([]);
    expect(last("edits")!.edits).toEqual([]);
  });

  it("source: the HTML of the open part follows the page, and the page follows it", () => {
    vi.useFakeTimers();
    try {
      open("source", ["edit"]);
      expect(rail()).toBeNull();
      expect(pane()!.disabled).toBe(true);
      receive({ op: "edit-open", target, html: "Old words" });
      expect(pane()!.value).toBe("Old words");
      receive({ op: "edited", target, before: "Old words", after: "Old <b>words</b>" });
      expect(pane()!.value).toBe("Old <b>words</b>");
      expect(screen.queryByRole("button", { name: /comment|resolved|detached/i })).toBeNull(); // their list is not on screen
      pane()!.focus();
      expect(document.activeElement).toBe(pane());
      fireEvent.change(pane()!, { target: { value: "New <b>w" } });
      act(() => void vi.advanceTimersByTime(100));
      fireEvent.change(pane()!, { target: { value: "New <b>wor" } });
      expect(last("edit-html")).toBeUndefined();
      act(() => void vi.advanceTimersByTime(400));
      expect(sent.filter((m) => m.op === "edit-html")).toEqual([{ op: "edit-html", html: "New <b>wor" }]);
      receive({ op: "edited", target, before: "Old words", after: "New <b>wor</b>" });
      expect(pane()!.value).toBe("New <b>wor"); // as it is being typed
      expect(doc.comments[0]!.target!.edit!.after).toBe("New <b>wor</b>");
      fireEvent.change(pane()!, { target: { value: "Gone" } });
      receive({ op: "edit-close" });
      expect(pane()!.disabled).toBe(true);
      receive({ op: "edit-open", target, html: "New" });
      fireEvent.change(pane()!, { target: { value: "Gone too" } });
      cleanup();
      act(() => void vi.advanceTimersByTime(1000));
      expect(sent.filter((m) => m.op === "edit-html")).toHaveLength(1); // nothing is written to a part no longer open
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops the typing while an element is picked, and while the agent has the document", async () => {
    open("edit", ["edit"]);
    await act(async () => {}); // the page is ready to be picked in
    fireEvent.click(screen.getAllByRole("button", { name: /comment/i })[0]!);
    expect(last("edit")).toEqual({ op: "edit", on: false });
    expect(said()).toContain("press Esc to go back to typing");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(last("edit")).toEqual({ op: "edit", on: true });
    show("edit", { readOnly: true });
    expect(last("edit")).toEqual({ op: "edit", on: false });
    expect(said()).toContain("cannot be changed now");
    show("source", { readOnly: true });
    expect(pane()!.placeholder).toContain("cannot be changed now");
  });

  it("keeps what was just typed in the pane when it is left, for a button or for another view", () => {
    vi.useFakeTimers();
    try {
      open("source", ["edit"]);
      receive({ op: "edit-open", target, html: "Old words" });
      fireEvent.change(pane()!, { target: { value: "New" } });
      fireEvent.blur(pane()!);
      expect(last("edit-html")).toEqual({ op: "edit-html", html: "New" });
      fireEvent.change(pane()!, { target: { value: "Newer" } });
      show("comment");
      expect(sent.slice(-2)).toEqual([{ op: "edit-html", html: "Newer" }, { op: "edit", on: false }]);
      act(() => void vi.advanceTimersByTime(1000));
      expect(sent.filter((m) => m.op === "edit-html")).toHaveLength(2);
      show("source");
      receive({ op: "edit-open", target, html: "Old words" });
      fireEvent.change(pane()!, { target: { value: "Paused" } });
      act(() => void vi.advanceTimersByTime(400)); // written by the pause
      fireEvent.blur(pane()!);
      expect(sent.filter((m) => m.op === "edit-html").map((m) => m.html)).toEqual(["New", "Newer", "Paused"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hands the turn over with what was typed last, once the page has told it", () => {
    vi.useFakeTimers();
    try {
      open("source", ["edit"]);
      const button = () => screen.getByRole("button", { name: /finish/i }) as HTMLButtonElement;
      const finish = () => fireEvent.click(button());
      finish(); // nothing is being typed
      expect(finished.mock.calls).toEqual([[[]]]);
      receive({ op: "edit-open", target, html: "Old words" });
      fireEvent.change(pane()!, { target: { value: "New words" } });
      finish();
      expect(finished).toHaveBeenCalledTimes(1);
      expect(sent.slice(-2)).toEqual([{ op: "edit-html", html: "New words" }, { op: "edit", on: false }]);
      expect(button().getAttribute("aria-disabled")).toBe("true");
      expect(button().disabled).toBe(false); // the keyboard stays on it
      expect(said()).toContain("last change");
      finish(); // pressed again, by someone who saw nothing happen
      receive({ op: "edited", target, before: "Old words", after: "New words" });
      expect(finished).toHaveBeenCalledTimes(1);
      receive({ op: "edit-close" });
      expect(button().getAttribute("aria-disabled")).not.toBe("true");
      expect(finished.mock.calls.slice(1)).toEqual([[["Change “Old words” to “New words”"]]]);
      expect(last("edit")).toEqual({ op: "edit", on: true }); // as before, for a turn that did not start
      // A page that does not answer does not keep the turn.
      receive({ op: "edit-open", target, html: "New words" });
      finish();
      expect(finished).toHaveBeenCalledTimes(2);
      act(() => void vi.advanceTimersByTime(1000));
      expect(finished).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["another view", () => show("comment")],
    ["a pick", () => fireEvent.click(screen.getAllByRole("button", { name: /comment/i })[0]!)],
  ])("waits for the last text also when %s has just ended the typing", async (_what, end) => {
    open("edit", ["edit"]);
    await act(async () => {});
    receive({ op: "edit-open", target, html: "Old words" });
    end();
    expect(last("edit")).toEqual({ op: "edit", on: false });
    fireEvent.click(screen.getByRole("button", { name: /finish/i }));
    expect(finished).not.toHaveBeenCalled();
    receive({ op: "edited", target, before: "Old words", after: "New words" });
    receive({ op: "edit-close" });
    expect(finished.mock.calls).toEqual([[["Change “Old words” to “New words”"]]]);
  });

  it("waits once for a page that does not answer, and hands over a turn that was finished even if the window goes", () => {
    vi.useFakeTimers();
    try {
      const finish = () => fireEvent.click(screen.getByRole("button", { name: /finish/i }));
      open("edit", ["edit"]);
      receive({ op: "edit-open", target, html: "Old words" });
      show("comment");
      finish();
      act(() => void vi.advanceTimersByTime(1000));
      expect(finished).toHaveBeenCalledTimes(1);
      finish(); // the part counts as closed by now
      expect(finished).toHaveBeenCalledTimes(2);
      show("edit");
      expect((screen.getByRole("button", { name: "Bold" }) as HTMLButtonElement).disabled).toBe(true);
      // Pressing Finish turn is the member's decision: closing the window right after does not take it back.
      receive({ op: "edit-open", target, html: "Old words" });
      finish();
      expect(finished).toHaveBeenCalledTimes(2);
      cleanup();
      expect(finished).toHaveBeenCalledTimes(3);
      act(() => void vi.advanceTimersByTime(1000));
      expect(finished).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not leave a host waiting when the window goes first", async () => {
    open("edit", ["edit"]);
    receive({ op: "edit-open", target, html: "Old words" });
    let done = false;
    act(() => { void settling().then(() => { done = true; }); });
    cleanup();
    await act(async () => {});
    expect(done).toBe(true);
  });

  it("tells a host that closes it once all that was typed is in the document", async () => {
    open("edit", ["edit"]);
    const done = vi.fn();
    await act(async () => { await settling(); }); // nothing is being typed
    receive({ op: "edit-open", target, html: "Old words" });
    act(() => { void settling().then(() => done(doc.comments.length)); void settling().then(() => done("both")); });
    await act(async () => {});
    expect(last("edit")).toEqual({ op: "edit", on: false });
    expect(done).not.toHaveBeenCalled();
    receive({ op: "edited", target, before: "Old words", after: "New words" });
    receive({ op: "edit-close" });
    await act(async () => {});
    expect(done.mock.calls).toEqual([[1], ["both"]]);
    expect(finished).not.toHaveBeenCalled();
  });

  it("changes nothing of a document the agent has just taken, whatever was on its way", () => {
    vi.useFakeTimers();
    try {
      open("source", ["edit"]);
      receive({ op: "edit-open", target, html: "Old words" });
      fireEvent.change(pane()!, { target: { value: "New" } });
      show("source", { readOnly: true });
      act(() => void vi.advanceTimersByTime(1000));
      receive({ op: "edited", target, before: "Old words", after: "Late" });
      expect(last("edit-html")).toBeUndefined();
      expect(doc.comments).toEqual([]);
      show("source");
      receive({ op: "edited", target, before: "Old words", after: "In time" });
      expect(doc.comments).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a comment and a reply half written while the comments are off the screen", async () => {
    open("comment", ["edit"], withEdit(empty, { target, before: "a", after: "b" }, "Kim"));
    await act(async () => {});
    const reply = () => document.querySelector<HTMLInputElement | HTMLTextAreaElement>(".ap-review-card .ap-review-actions :is(input, textarea)")!;
    fireEvent.change(reply(), { target: { value: "but wh" } });
    for (const view of ["read", "source"] as const) {
      show(view);
      expect(rail()).toBeNull();
      expect(reply().value).toBe("but wh"); // where a host looks for unfinished text
      show("comment");
      expect(rail()).toBeTruthy();
      expect(reply().value).toBe("but wh");
    }
  });

  it("ends the picking when its comments go off the screen", async () => {
    for (const view of ["read", "source"] as const) {
      open("comment", ["edit"]);
      await act(async () => {});
      fireEvent.click(screen.getAllByRole("button", { name: /comment/i })[0]!);
      expect(picking).toHaveBeenLastCalledWith(true);
      show(view);
      expect(picking).toHaveBeenLastCalledWith(false);
      cleanup();
    }
  });

  it("offers comments only where the page cannot be typed on, and leaves a host without views as it was", () => {
    open("edit", undefined);
    expect(views).toHaveBeenLastCalledWith(["read", "comment"]);
    expect(rail()).toBeTruthy();
    expect(bars()).toBe(1);
    expect(sent).toEqual([]);
    cleanup();
    open(null, ["edit"]);
    expect(rail()).toBeTruthy();
    expect(bars()).toBe(1);
    expect(last("edit")).toEqual({ op: "edit", on: false });
  });
});
