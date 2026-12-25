// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A host with its own Read / Comment / Edit / Source control (Api.viewMode): what each shows, and typing on the
// rendered page. happy-dom has no typing, so a test changes the open block's DOM as the browser would and says "input".

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { forwardRef, useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ViewMode } from "../src/api";
import { createMemoryApi } from "../src/memoryApi";

let source: { value: string; editable: boolean; onChange: (body: string) => void } | null = null;
vi.mock("../src/SourceEditor", () => ({
  SourceEditor: forwardRef(function SourceEditorStub(props: unknown, ref: React.Ref<unknown>) {
    source = props as typeof source;
    useImperativeHandle(ref, () => ({ scrollToLine() {}, selectRange() {} }));
    return <div data-testid="source" />;
  }),
}));

const DOC = `# Plan

Ship [the thing](#cmt-aa) soon.

- one
- two

See [docs][d].

[d]: https://x.test

<!--inplan v1
[{"id":"cmt-aa","author":"user","text":"when?","resolved":true}]
-->
`;

let set: (m: ViewMode) => void;
async function open(mode: ViewMode, content = DOC, more: Record<string, unknown> = {}) {
  let now = mode;
  const subs = new Set<() => void>();
  set = (m) => act(() => { now = m; subs.forEach((cb) => cb()); });
  const memory = createMemoryApi({ content });
  (window as unknown as { api: unknown }).api = { ...memory.api, ...more, viewMode: { get: () => now, subscribe: (cb: () => void) => { subs.add(cb); return () => subs.delete(cb); } } };
  const { App } = await import("../src/App");
  await act(async () => void render(<App />));
  await waitFor(() => expect(document.querySelector(".ap-rendered h1")).toBeTruthy());
}
const block = (text: string) => [...document.querySelectorAll<HTMLElement>(".ap-rendered :is(p, h1, [data-md=item])")].find((el) => (el.textContent ?? "").includes(text))!;
const type = (el: HTMLElement, html: string) => {
  el.innerHTML = html;
  fireEvent.input(el);
};
/** Ctrl+key on the document: whether the editor took it. */
const press = (key: string, more = {}) => !fireEvent.keyDown(document, { key, ctrlKey: true, ...more });
/** The document's text, as the source pane has it. */
const text = () => { set("source"); return source!.value; };

beforeEach(() => {
  source = null;
  document.body.innerHTML = "";
});
afterEach(cleanup);

describe("a host's view control", () => {
  it("shows the page alone to read: no bars, no comments, no marks, nothing to type on", async () => {
    await open("read");
    expect(document.querySelector(".ap-topbar, .ap-statusbar, .ap-rail, .ap-edit-toolbar")).toBeNull();
    expect(document.querySelector(".ap-rendered .ap-anchor")).toBeNull();
    fireEvent.click(block("Plan"));
    expect(document.querySelector("[contenteditable]")).toBeNull();
  });

  it("shows the comments to comment, with the page not editable", async () => {
    await open("comment");
    expect(document.querySelector(".ap-topbar")).toBeTruthy();
    expect(document.querySelector(".ap-rail")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "panes" })).toBeNull();
    expect((screen.getByRole("button", { name: /comment on doc/i }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(block("Plan"));
    expect(document.querySelector("[contenteditable]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /find/i }));
    expect(screen.queryByRole("checkbox", { name: /replace/i })).toBeNull();
  });

  it("types on the page, and one undo takes a block's edit back", async () => {
    await open("edit");
    expect(document.querySelector(".ap-rail")).toBeTruthy();
    const el = block("Ship");
    // Its comment is resolved and hidden elsewhere; here the anchor shows, or the edit would drop it.
    expect(el.querySelector("[data-cmt=cmt-aa]")).toBeTruthy();
    fireEvent.click(el);
    expect(el.getAttribute("contenteditable")).toBe("true");
    type(el, el.innerHTML.replace("soon", "to<b>day</b>"));
    const saved = vi.spyOn((window as unknown as { api: { reportState(d: boolean, c: string): void } }).api, "reportState");
    await waitFor(() => expect(saved.mock.calls.at(-1)).toEqual([true, expect.stringContaining("to**day**")])); // unsaved, with the edit
    expect(el.isConnected).toBe(true); // the block typed on is not drawn anew under the caret
    type(el, el.innerHTML.replace("Ship", "Send"));
    fireEvent.keyDown(el, { key: "Escape" });
    await waitFor(() => expect(document.querySelector("[contenteditable]")).toBeNull());
    set("source");
    expect(source!.value).toContain("\nSend [the thing](#cmt-aa) to**day**.\n\n- one\n- two\n");
    fireEvent.keyDown(document, { key: "z", ctrlKey: true });
    expect(source!.value).toContain("\nShip [the thing](#cmt-aa) soon.\n");
  });

  it("goes from one block to the next with the first one's edit kept", async () => {
    await open("source");
    fireEvent.click(block("two"));
    type(document.querySelector<HTMLElement>("[contenteditable]")!, "second");
    fireEvent.click(block("Plan")); // before the typing pause ends
    await waitFor(() => expect(source!.value).toContain("- one\n- second\n"));
    expect(block("second").hasAttribute("contenteditable")).toBe(false);
  });

  it("gives way to a change of the text from elsewhere", async () => {
    await open("source");
    const el = block("Plan");
    fireEvent.click(el);
    act(() => source!.onChange(source!.value.replace("# Plan", "# Newer")));
    await waitFor(() => expect(block("Newer")).toBeTruthy());
    expect(document.querySelector("[contenteditable]")).toBeNull();
    vi.useFakeTimers();
    try {
      type(el, "Stale");
      act(() => void vi.advanceTimersByTime(1000));
    } finally {
      vi.useRealTimers();
    }
    expect(source!.value).toContain("# Newer");
  });

  it("says where a part it cannot write back is edited", async () => {
    await open("edit");
    fireEvent.click(block("See"));
    expect(document.querySelector("[contenteditable]")).toBeNull();
    expect(document.body.textContent).toContain("can be edited in the source only");
  });

  it("takes back one block at a time, brings it back, and forgets that after a new edit", async () => {
    await open("edit");
    const change = async (from: string, to: string) => {
      fireEvent.click(block(from));
      type(document.querySelector<HTMLElement>("[contenteditable]")!, to);
      // With the block open, undo is the browser's own, for the typing.
      expect(press("z")).toBe(false);
      fireEvent.keyDown(block(to), { key: "Escape" });
      await waitFor(() => expect(block(to).hasAttribute("contenteditable")).toBe(false));
    };
    await change("one", "first");
    await change("two", "second");
    expect(press("z")).toBe(true);
    expect(text()).toContain("- first\n- two\n");
    press("z");
    expect(text()).toContain("- one\n- two\n");
    press("z", { shiftKey: true });
    expect(text()).toContain("- first\n- two\n");
    set("edit");
    await change("Plan", "Road map");
    press("z", { shiftKey: true });
    expect(text()).toContain("# Road map");
    expect(text()).toContain("- first\n- two\n");
  });

  it("goes from block to block and opens one by keyboard; Enter ends a heading and breaks a paragraph's line", async () => {
    await open("edit");
    const exec = vi.fn();
    document.execCommand = exec as unknown as typeof document.execCommand;
    const stops = () => [...document.querySelectorAll<HTMLElement>(".ap-rendered [tabindex='0']")];
    expect(stops()).toEqual([block("Plan")]);
    block("Plan").focus();
    fireEvent.keyDown(block("Plan"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(block("Ship"));
    expect(stops()).toEqual([block("Ship")]);
    fireEvent.keyDown(block("Ship"), { key: "ArrowUp" });
    fireEvent.keyDown(block("Plan"), { key: "Enter" });
    expect(block("Plan").getAttribute("contenteditable")).toBe("true");
    fireEvent.keyDown(block("Plan"), { key: "Enter", isComposing: true });
    expect(block("Plan").getAttribute("contenteditable")).toBe("true"); // the Enter that ends a composed word
    fireEvent.keyDown(block("Plan"), { key: "Enter" });
    await waitFor(() => expect(block("Plan").hasAttribute("contenteditable")).toBe(false));
    expect(document.activeElement).toBe(block("Plan")); // still there for the arrows
    expect(exec).not.toHaveBeenCalled();
    fireEvent.click(block("Ship"));
    fireEvent.keyDown(block("Ship"), { key: "Enter" });
    expect(exec.mock.calls).toEqual([["insertLineBreak"]]);
  });

  it("pastes words only, on one line in a heading", async () => {
    await open("edit");
    const exec = vi.fn();
    document.execCommand = exec as unknown as typeof document.execCommand;
    const paste = (el: HTMLElement) => fireEvent.paste(el, { clipboardData: { getData: () => "a\n b", files: [] } });
    paste(block("Plan")); // nothing is open
    expect(exec).not.toHaveBeenCalled();
    fireEvent.click(block("Plan"));
    paste(block("Plan"));
    fireEvent.keyDown(block("Plan"), { key: "Escape" });
    await waitFor(() => expect(document.querySelector("[contenteditable]")).toBeNull());
    fireEvent.click(block("Ship"));
    paste(block("Ship"));
    expect(exec.mock.calls).toEqual([["insertText", false, "a b"], ["insertText", false, "a\n b"]]);
  });

  it("writes an edit to the document that owns the text, where there is one", async () => {
    const setText = vi.fn();
    await open("edit", DOC, { binding: { extensions: [], getText: () => DOC, setText } });
    const report = vi.spyOn((window as unknown as { api: { reportState(d: boolean, c: string): void } }).api, "reportState");
    fireEvent.click(block("Plan"));
    type(block("Plan"), "Road map");
    fireEvent.keyDown(block("Road map"), { key: "Escape" });
    await waitFor(() => expect(setText).toHaveBeenCalledWith(expect.stringContaining("# Road map")));
    expect(report.mock.calls.every(([dirty]) => dirty === false)).toBe(true);
  });

  it("keeps the keys that change the document from a page to read, and gives them back to comment", async () => {
    await open("read");
    const save = vi.spyOn((window as unknown as { api: { save(): Promise<void> } }).api, "save");
    for (const key of ["s", "z", "/"]) expect(press(key)).toBe(true); // taken, and nothing done
    expect(save).not.toHaveBeenCalled();
    expect(document.querySelector(".ap-composer")).toBeNull();
    set("comment");
    press("/");
    expect(document.querySelector(".ap-composer")).toBeTruthy();
    press("s");
    expect(save).toHaveBeenCalled();
  });

  it("closes an open block with its edit when the view changes", async () => {
    await open("edit");
    fireEvent.click(block("Plan"));
    type(block("Plan"), "Road map");
    set("comment"); // before the typing pause ends
    expect(document.querySelector("[contenteditable]")).toBeNull();
    set("source");
    await waitFor(() => expect(source!.value).toContain("# Road map"));
    set("read");
    expect(block("Road map")).toBeTruthy();
    expect(document.querySelector("[contenteditable]")).toBeNull();
  });
});
