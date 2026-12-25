// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The rendered document, which can be typed on when `editable`: a click opens the block under it (a paragraph, a
// heading, a list item's text, a table cell), and what is typed goes back to that block's lines in the source
// (renderedEdit.ts). While a block is open the page on screen stays as it is, so the caret does too; the source pane
// and everything else follow each edit. The page is drawn anew once the block closes: at a click on another one, at
// Escape, or when the text changes from elsewhere. Focus may leave it meanwhile, to a comment or a button.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type JSX, type MouseEvent } from "react";
import { flushSync } from "react-dom";
import { useT } from "./i18n";
import { IconBold, IconItalic, IconLink } from "./Icons";
import { canEdit, inlineMarkdown, locateBlock, replaceBlock, type BlockRef, type BlockSpan } from "./renderedEdit";

export type EditCommand = { name: "bold" | "italic" | "unlink" } | { name: "link"; href: string };

export interface RenderedMarkdownProps {
  html: string;
  /** The Markdown `html` was rendered from. */
  body: string;
  editable?: boolean;
  /** An edit: the whole source after it. `first` marks the first one of a block, one step of undo. */
  onBody?: (body: string, first: boolean) => void;
  /** Clicked something that cannot be edited here (code, a reference link). */
  onRefused?: () => void;
  /** The source line of the block just opened. */
  onLine?: (line: number) => void;
  /** Whether a block is open, for the buttons that act on it. */
  onOpen?: (open: boolean) => void;
  /** Buttons outside the document: bold, italic, link. */
  onCommand?: (run: (command: EditCommand) => void) => () => void;
  onClick?: (e: MouseEvent<HTMLDivElement>) => void;
  onPaste?: (e: ClipboardEvent<HTMLDivElement>) => void;
}

const UNIT = "p[data-line], h1[data-line], h2[data-line], h3[data-line], h4[data-line], h5[data-line], h6[data-line], [data-md=item], td, th";
/** How long typing pauses before it reaches the source. */
const SETTLE_MS = 150;

/** `was`: the text before the last edit, which the page may still be drawn from. `range`: what is selected in it, which a field that takes the focus takes away. */
type Session = { el: HTMLElement; ref: BlockRef; span: BlockSpan; body: string; was: string; edited: boolean; range: Range | null };

function refOf(el: HTMLElement): BlockRef | null {
  if (el.matches("td, th")) {
    const row = el.closest<HTMLElement>("tr[data-line]");
    return row ? { kind: "cell", line: Number(row.dataset.line), cell: [...row.children].indexOf(el) } : null;
  }
  return { kind: /^H[1-6]$/.test(el.tagName) ? "heading" : "text", line: Number(el.dataset.line) };
}

/** The caret's place under a point, in either of the two ways browsers offer. */
function caretAt(doc: Document, x: number, y: number): Range | null {
  if (doc.caretRangeFromPoint) return doc.caretRangeFromPoint(x, y);
  const at = (doc as unknown as { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null }).caretPositionFromPoint?.(x, y);
  if (!at) return null;
  const range = doc.createRange();
  range.setStart(at.offsetNode, at.offset);
  return range;
}

/** A selection of `root`'s text as offsets, which outlive the elements it is in. */
function offsetsOf(root: HTMLElement, range: Range): [number, number] {
  const upTo = (node: Node, offset: number): number => {
    const r = root.ownerDocument.createRange();
    r.setStart(root, 0);
    r.setEnd(node, offset);
    return r.toString().length;
  };
  return [upTo(range.startContainer, range.startOffset), upTo(range.endContainer, range.endOffset)];
}

function selectOffsets(root: HTMLElement, [from, to]: [number, number]): void {
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, 4 /* text */);
  const range = doc.createRange();
  let at = 0;
  let started = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const end = at + (node.nodeValue ?? "").length;
    if (!started && from < end) {
      range.setStart(node, from - at);
      started = true;
    }
    if (started && to <= end) {
      range.setEnd(node, to - at);
      const selection = doc.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return;
    }
    at = end;
  }
}

/** What a typed address links to, or null when it is none a document should carry. */
export function linkTarget(typed: string): string | null {
  const s = typed.trim();
  if (!s) return null;
  if (/^(https?:|mailto:|tel:)/i.test(s) || /^[#/.]/.test(s)) return s;
  if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(s)) return null;
  if (/^[^\s@/]+@[^\s@/]+\.[a-z]{2,}$/i.test(s)) return `mailto:${s}`;
  return /^[^\s/]+\.[a-z]{2,}([:/?#]|$)/i.test(s) && !/\.(md|markdown|html?|txt|pdf|png|jpe?g|csv)$/i.test(s) ? `https://${s}` : s;
}

export function RenderedMarkdown(props: RenderedMarkdownProps): JSX.Element {
  const { html, body, editable = false, onCommand } = props;
  const root = useRef<HTMLDivElement>(null);
  const session = useRef<Session | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(props);
  latest.current = props;
  // Counts what must be drawn anew although its HTML may be the same: the page as it was typed on is not React's.
  const [drawn, redraw] = useState(0);

  // Someone else changed the text (the agent, the source pane): what is open is of the text before.
  const overtaken = !!session.current && session.current.body !== body && session.current.was !== body;
  const shown = useRef(html);
  if (!session.current || overtaken) shown.current = html;

  const send = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const s = session.current;
    if (!s) return;
    const next = replaceBlock(s.body, s.span, inlineMarkdown(s.el, s.span));
    if (next.span.content === s.span.content) return;
    s.was = s.body;
    s.body = next.body;
    s.span = next.span;
    const first = !s.edited;
    s.edited = true;
    latest.current.onBody?.(next.body, first);
  }, []);

  const drop = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (!session.current) return;
    session.current = null;
    redraw((n) => n + 1);
    latest.current.onOpen?.(false);
  }, []);

  const close = useCallback(() => {
    send();
    drop();
  }, [send, drop]);

  useLayoutEffect(() => {
    if (session.current?.body === body) session.current.was = body;
    if (session.current && overtaken) drop();
    else if (session.current && !editable) close(); // with what was typed since the last pause
  });
  useEffect(() => {
    const doc = root.current!.ownerDocument;
    const selected = (): void => {
      const s = session.current;
      const selection = doc.getSelection();
      if (s && selection && selection.rangeCount > 0 && s.el.contains(selection.anchorNode) && s.el.contains(selection.focusNode)) s.range = selection.getRangeAt(0).cloneRange();
    };
    doc.addEventListener("selectionchange", selected);
    return () => {
      doc.removeEventListener("selectionchange", selected);
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  const run = useCallback((command: EditCommand) => {
    const s = session.current;
    if (!s) return;
    const doc = s.el.ownerDocument;
    const { range } = s;
    s.el.focus({ preventScroll: true });
    if (range) {
      const selection = doc.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
    doc.execCommand("styleWithCSS", false, "false");
    if (command.name === "link") doc.execCommand("createLink", false, command.href);
    else doc.execCommand(command.name);
    send();
  }, [send]);
  useEffect(() => (editable ? onCommand?.(run) : undefined), [editable, onCommand, run]);

  const open = (el: HTMLElement, x: number, y: number): void => {
    const ref = refOf(el);
    const text = latest.current.body;
    const span = ref && locateBlock(text, ref);
    if (!ref || !span || !canEdit(el, span)) {
      latest.current.onRefused?.();
      return;
    }
    session.current = { el, ref, span, body: text, was: text, edited: false, range: null };
    el.setAttribute("contenteditable", "true");
    el.focus({ preventScroll: true });
    // Words selected with the click that opened it stay selected; else the caret goes where the click was.
    const selection = el.ownerDocument.getSelection();
    const kept = selection && selection.rangeCount > 0 && !selection.isCollapsed && el.contains(selection.anchorNode) && el.contains(selection.focusNode);
    const at = kept ? null : caretAt(el.ownerDocument, x, y);
    if (selection && at && el.contains(at.startContainer)) {
      selection.removeAllRanges();
      selection.addRange(at);
    }
    latest.current.onLine?.(ref.line);
    latest.current.onOpen?.(true);
  };

  const onClick = (e: MouseEvent<HTMLDivElement>): void => {
    if (!editable) return props.onClick?.(e);
    const target = e.target as HTMLElement;
    if (target.closest("a, input")) e.preventDefault(); // a link is text to edit here, not a way out
    if (target.closest("[data-cmt]")) props.onClick?.(e); // its comment comes up beside the page
    if (session.current?.el.contains(target)) return;
    const wanted = target.closest(UNIT) ?? target.closest("pre, table, blockquote, li, img, hr");
    if (session.current) {
      // The page is drawn again with the edit in it, so the block is looked for once more under the same point.
      const selection = target.ownerDocument.getSelection();
      const range = selection && selection.rangeCount > 0 && !selection.isCollapsed ? selection.getRangeAt(0) : null;
      const kept = range && root.current?.contains(range.commonAncestorContainer) ? offsetsOf(root.current, range) : null;
      flushSync(close);
      if (kept && root.current) selectOffsets(root.current, kept);
      const under = caretAt(target.ownerDocument, e.clientX, e.clientY)?.startContainer;
      const el = (under instanceof Element ? under : under?.parentElement)?.closest<HTMLElement>(UNIT);
      if (el && root.current?.contains(el)) open(el, e.clientX, e.clientY);
      return;
    }
    if (!wanted) return;
    if (wanted.matches(UNIT)) open(wanted as HTMLElement, e.clientX, e.clientY);
    else if (wanted.matches("pre, img")) props.onRefused?.();
  };

  return (
    <div
      // Remounted, not patched: the browser has changed what React put here.
      key={drawn}
      ref={root}
      className={`ap-rendered${editable ? " ap-rendered--edit" : ""}`}
      tabIndex={-1}
      dangerouslySetInnerHTML={{ __html: shown.current }}
      onClick={onClick}
      onInput={() => {
        if (!session.current) return;
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(send, SETTLE_MS);
      }}
      onBlur={(e) => {
        if (e.target === session.current?.el) send();
      }}
      onKeyDown={(e) => {
        if (!session.current) return;
        if (e.key === "Escape") {
          e.stopPropagation();
          close();
        } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
          // A new line of the same block. A heading and a cell have one line only.
          e.preventDefault();
          if (session.current.ref.kind === "text") session.current.el.ownerDocument.execCommand("insertLineBreak");
          else close();
        }
      }}
      onPaste={(e) => {
        const text = e.clipboardData?.getData("text/plain");
        if (!session.current || !text) return props.onPaste?.(e);
        e.preventDefault();
        session.current.el.ownerDocument.execCommand("insertText", false, session.current.ref.kind === "text" ? text : text.replace(/\s*\n\s*/g, " "));
      }}
    />
  );
}

/** The buttons that act on the open block. */
export function RenderedToolbar({ open, run }: { open: boolean; run: (command: EditCommand) => void }): JSX.Element {
  const t = useT();
  const [address, setAddress] = useState<string | null>(null);
  const [wrong, setWrong] = useState(false);
  useEffect(() => {
    if (!open) setAddress(null);
  }, [open]);
  const link = (): void => {
    const href = linkTarget(address ?? "");
    if (!href) return setWrong(true);
    run({ name: "link", href });
    setAddress(null);
  };
  return (
    // The words selected on the page stay selected when a button is pressed.
    <div className="ap-src-toolbar ap-edit-toolbar" role="toolbar" aria-label={t("edit.tools")} onMouseDown={(e) => (e.target as HTMLElement).closest("button") && e.preventDefault()}>
      <div className="ap-seg">
        <button type="button" disabled={!open} title={t("source.bold")} aria-label={t("source.bold")} onClick={() => run({ name: "bold" })}><IconBold /></button>
        <button type="button" disabled={!open} title={t("source.italic")} aria-label={t("source.italic")} onClick={() => run({ name: "italic" })}><IconItalic /></button>
        <button type="button" disabled={!open} title={t("source.link")} aria-label={t("source.link")} aria-expanded={address !== null} onClick={() => { setWrong(false); setAddress((a) => (a === null ? "" : null)); }}><IconLink /></button>
      </div>
      {address === null ? (
        !open && <span className="ap-muted">{t("edit.hint")}</span>
      ) : (
        <form className="ap-edit-link" onSubmit={(e) => { e.preventDefault(); link(); }}>
          <input autoFocus aria-label={t("edit.linkTo")} aria-invalid={wrong} placeholder={t("edit.linkTo")} value={address} onChange={(e) => { setWrong(false); setAddress(e.target.value); }} onKeyDown={(e) => e.key === "Escape" && setAddress(null)} />
          <button type="submit">{t("edit.linkAdd")}</button>
          <button type="button" onClick={() => { run({ name: "unlink" }); setAddress(null); }}>{t("edit.linkRemove")}</button>
        </form>
      )}
    </div>
  );
}
