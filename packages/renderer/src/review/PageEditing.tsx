// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The review window's Edit and Source views of a web page: the buttons over the page, and the HTML of the part being
// typed on beside it. pageEditor.ts has the messages and how an edit becomes a comment.

import { useEffect, useRef, useState, type JSX, type RefObject } from "react";
import type { ParsedDocument } from "@inplan/core";
import type { ViewMode } from "../api";
import { useT } from "../i18n";
import { RenderedToolbar } from "../RenderedMarkdown";
import type { PageAdapter } from "./adapter";
import { pageEdits, withEdit } from "./pageEditor";

const WRITE_MS = 300;
/** How long the page may take to say what was typed last, before the turn goes without it. */
const CLOSE_MS = 1000;

export interface PageEditing {
  /** The view to show: the host's, but for one this page cannot have. Null: the host has no control of its own. */
  view: ViewMode | null;
  toolbar: JSX.Element | null;
  source: JSX.Element | null;
  /** Hand the turn over with everything typed so far, also what the page has not told yet. Once, however often it is pressed. */
  finish: () => void;
  /** Waiting for the page to tell it. */
  closing: boolean;
}

export function usePageEditing(o: {
  adapter: PageAdapter | null;
  view: ViewMode | null;
  /** Why nothing can be typed now: the document is locked (the agent has it), or an element is being picked. */
  paused: "locked" | "picking" | null;
  doc: ParsedDocument;
  docRef: RefObject<ParsedDocument>;
  author: string;
  onChange(doc: ParsedDocument): void;
  onFinishTurn?: (() => void) | undefined;
  onSettle?: ((settle: () => Promise<void>) => () => void) | undefined;
  /** Which views this page can have, for the host's control. */
  onViews?: ((views: ViewMode[]) => void) | undefined;
}): PageEditing {
  const t = useT();
  const editor = o.adapter?.editor ?? null;
  const [can, setCan] = useState(false);
  const [open, setOpen] = useState<{ html: string } | null>(null);
  const [missed, setMissed] = useState(false);
  const latest = useRef(o);
  latest.current = o;
  /** The typing is being ended: "closing" until the page has closed the part typed on, then "closed". */
  const [closing, setClosing] = useState<"closing" | "closed" | null>(null);
  /** What to do then, in order. */
  const after = useRef<Array<() => void>>([]);
  const finishing = useRef(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** What was typed in the pane and is not on the page yet. */
  const unwritten = useRef<string | null>(null);
  const forget = (): void => { clearTimeout(timer.current); unwritten.current = null; };
  const write = (): void => {
    const html = unwritten.current;
    forget();
    if (html !== null) editor?.write(html);
  };

  const editing = o.view === "edit" || o.view === "source";
  const view = editing && !can ? "comment" : o.view;

  useEffect(() => {
    setOpen(null);
    if (!editor) { setCan(false); return; }
    const off = [
      editor.onCan(setCan),
      editor.onOpen((next) => { if (!next) setClosing((c) => c && "closed"); forget(); setOpen(next && { html: next.html }); setMissed(false); }),
      editor.onMiss(() => setMissed(true)),
      editor.onEdited((edited) => {
        if (latest.current.paused === "locked") return; // sent before the page heard that the agent has the document
        // Not under the hands of someone typing the HTML itself.
        if (area.current?.ownerDocument.activeElement !== area.current) setOpen((cur) => cur && { html: edited.after });
        const { docRef, author, onChange } = latest.current;
        const next = withEdit(docRef.current!, edited, author);
        if (next !== docRef.current) onChange(next);
      }),
    ];
    return () => { forget(); off.forEach((f) => f()); };
  }, [editor]);

  const { onViews } = o;
  useEffect(() => onViews?.(can ? ["read", "comment", "edit", "source"] : ["read", "comment"]), [onViews, can]);
  // Reading is the page as it is.
  const editsJson = JSON.stringify(o.view === "read" ? [] : pageEdits(o.doc));
  useEffect(() => editor?.show(JSON.parse(editsJson)), [editor, editsJson]);
  const on = editing && can && !o.paused && !closing;
  useEffect(() => {
    // What was typed in the pane a moment ago still counts, unless the agent has the document by now.
    if (!on) (latest.current.paused === "locked" ? forget : write)();
    editor?.set(on);
  }, [editor, on]);

  // Once the last edit is in the document: this runs after the render that has it.
  useEffect(() => {
    if (closing === "closed") {
      setClosing(null);
      after.current.splice(0).forEach((then) => then());
    }
    if (closing !== "closing") return;
    const late = setTimeout(() => { setOpen(null); setClosing("closed"); }, CLOSE_MS);
    return () => clearTimeout(late);
  }, [closing]);
  // Who waits is not left waiting when the window goes first; a Finish turn that was pressed still goes.
  useEffect(() => () => after.current.splice(0).forEach((then) => then()), []);
  const settled = (then: () => void): void => {
    // Also when the typing was ended a moment ago, by another view or a pick: the page has yet to tell its last text.
    if (!closing && !open) return then();
    after.current.push(then);
    if (!closing) setClosing("closing");
  };
  const settle = useRef(settled);
  settle.current = settled;
  const { onSettle } = o;
  useEffect(() => onSettle?.(() => new Promise<void>((done) => settle.current(done))), [onSettle]);

  const typed = (html: string): void => {
    setOpen({ html });
    clearTimeout(timer.current);
    unwritten.current = html;
    timer.current = setTimeout(write, WRITE_MS);
  };
  const hint = closing ? t("review.editClosing") : o.paused ? t(o.paused === "picking" ? "review.editPicking" : "review.editLocked") : null;
  return {
    view,
    finish: () => {
      if (finishing.current) return;
      finishing.current = true;
      settled(() => { finishing.current = false; latest.current.onFinishTurn?.(); });
    },
    closing: closing !== null,
    toolbar: editing && can ? (
      <RenderedToolbar
        // The page does not say what is selected: Remove link is there when the part has a link.
        block={on && open ? { link: /<a[\s>]/i.test(open.html) } : null}
        hint={hint ?? t(missed ? "review.editMiss" : open ? "edit.hintOpen" : "review.editHint")}
        run={(command) => editor?.run(command)}
      />
    ) : null,
    source: view === "source" ? (
      <aside className="ap-review-rail ap-review-source" aria-label={t("review.source")}>
        <label>
          {t("review.source")}
          <textarea ref={area} spellCheck={false} disabled={!on || !open} value={open?.html ?? ""} placeholder={hint ?? t("review.sourceEmpty")} onChange={(e) => typed(e.target.value)} onBlur={write} />
        </label>
      </aside>
    ) : null,
  };
}
