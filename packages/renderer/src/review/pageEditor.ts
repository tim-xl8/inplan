// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Typing on a reviewed web page (RadioWright's edit mode, packages/viewer/src/edit.ts there). The page shows an edit; the
// website is not changed by it. An edit is kept as a comment on its element, with what the element said and what it
// should say, so it reaches the agent the way every comment does.

import { isWebTarget, type Comment, type ParsedDocument, type WebTarget } from "@inplan/core";
import { addWebComment, deleteComment } from "../docOps";
import type { EditCommand } from "../RenderedMarkdown";

/** An edit as the page shows it. `before` and `after` are the element's content as HTML. */
export interface PageEdit {
  id: string;
  target: WebTarget;
  before: string;
  after: string;
}
export type EditedElement = { target: WebTarget; before: string; after: string };

/** The page's side of editing. A viewer that has none never says it can, and is sent nothing. */
export interface PageEditor {
  onCan(cb: (can: boolean) => void): () => void;
  set(on: boolean): void;
  show(edits: PageEdit[]): void;
  run(command: EditCommand): void;
  /** The open element's content, from the source pane. */
  write(html: string): void;
  onOpen(cb: (open: { target: WebTarget; html: string } | null) => void): () => void;
  onEdited(cb: (edited: EditedElement) => void): () => void;
  /** Clicked where there is no text to edit. */
  onMiss(cb: () => void): () => void;
}

function listeners<T>() {
  const set = new Set<(v: T) => void>();
  return { on: (cb: (v: T) => void) => { set.add(cb); return () => void set.delete(cb); }, emit: (v: T) => set.forEach((cb) => cb(v)) };
}

/** `send` posts to the viewer; `receive` is given its messages and says whether one was for the editor. */
export function createPageEditor(send: (m: Record<string, unknown>) => void): { editor: PageEditor; receive(m: Record<string, unknown>): boolean } {
  const cans = listeners<boolean>(), opens = listeners<{ target: WebTarget; html: string } | null>(), edits = listeners<EditedElement>(), misses = listeners<void>();
  let can = false;
  let on = false;
  let list: PageEdit[] = [];
  // What the page should show, said again when it starts over.
  const replay = () => {
    if (!can) return;
    send({ op: "edits", edits: list });
    send({ op: "edit", on });
  };
  return {
    editor: {
      onCan: (cb) => { cb(can); return cans.on(cb); },
      set(next) { if (on !== next) { on = next; if (can) send({ op: "edit", on }); } },
      show(next) { list = next; if (can) send({ op: "edits", edits: list }); },
      run(command) { if (can && command.name !== "focus") send({ op: "format", ...command }); },
      write(html) { if (can) send({ op: "edit-html", html }); },
      onOpen: opens.on,
      onEdited: edits.on,
      onMiss: misses.on,
    },
    receive(m) {
      if (m.op === "ready") {
        can = Array.isArray(m.can) && m.can.includes("edit");
        cans.emit(can);
        replay();
        return false; // the adapter's too
      }
      // The viewer went to another browser and dropped it all: what is on that page is shown again if it is there.
      if (m.op === "mode" && m.on === false) { opens.emit(null); replay(); return false; }
      if (m.op === "edit-open" && isWebTarget(m.target) && typeof m.html === "string") opens.emit({ target: m.target, html: m.html });
      else if (m.op === "edited" && isWebTarget(m.target) && typeof m.before === "string" && typeof m.after === "string") edits.emit({ target: m.target, before: m.before, after: m.after });
      else if (m.op === "edit-close") opens.emit(null);
      else if (m.op === "edit-miss") misses.emit();
      else return false;
      return true;
    },
  };
}

const editOf = (c: Comment): { before: string; after: string } | null => {
  const e = c.target?.edit;
  return e && typeof e.before === "string" && typeof e.after === "string" ? e : null;
};

/** The edits still to be made: those whose comment is open. */
export const pageEdits = (doc: ParsedDocument): PageEdit[] => doc.comments.flatMap((c) => {
  const e = c.resolved ? null : editOf(c);
  return e && c.target ? [{ id: c.id, target: c.target, before: e.before, after: e.after }] : [];
});

const words = (html: string): string => {
  const el = document.implementation.createHTMLDocument("").createElement("div");
  el.innerHTML = html;
  el.querySelectorAll("br").forEach((br) => br.replaceWith("\n"));
  el.querySelectorAll("img").forEach((img) => img.replaceWith(`[picture${img.getAttribute("alt") ? `: ${img.getAttribute("alt")}` : ""}]`));
  return (el.textContent ?? "").replace(/[^\S\n]+/g, " ").trim();
};
const marks = (html: string): string => (html.match(/<[^>]*>/g) ?? []).join("");

/** What an edit asks for, in words for the agent and the member: `after` as HTML only when more than words changed. */
export function editText(before: string, after: string): string {
  const [from, to] = [words(before), words(after)];
  const ask = !to ? `Remove this text: “${from}”` : from === to ? `Change how this text is written: “${from}”` : `Change “${from}” to “${to}”`;
  const html = after.replace(/ data-picture="[^"]*"/g, "");
  return marks(before) === marks(after) ? ask : `${ask}\nAs HTML: ${html}`;
}

const sameElement = (a: WebTarget, b: WebTarget): boolean => a.selector === b.selector && (a.f ?? "") === (b.f ?? "");

/** The document with this edit: a new comment on the element, the one there with the new text, or, when the element says
 *  again what it said, none (kept, resolved, if someone has replied to it). The one there is of the same words too: another
 *  page of the site can have another element where this one is. */
export function withEdit(doc: ParsedDocument, { target, before, after }: EditedElement, author: string): ParsedDocument {
  const was = doc.comments.find((c) => !c.resolved && editOf(c)?.before === before && c.target && sameElement(c.target, target));
  const same = before === after;
  if (!was) return same ? doc : addWebComment(doc, { ...target, edit: { before, after } }, { text: editText(before, after), author }).doc;
  if (same && !doc.comments.some((c) => c.parentId === was.id)) return deleteComment(doc, was.id);
  const next: Comment = same ? { ...was, resolved: true } : { ...was, text: editText(before, after), target: { ...was.target!, edit: { before, after } } };
  return { ...doc, comments: doc.comments.map((c) => (c === was ? next : c)) };
}
