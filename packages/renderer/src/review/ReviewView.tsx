// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The editor for a review document: the reviewed page on the left (an iframe the page adapter
// drives), the comment rail on the right. Picking an element opens a composer in the rail; the new
// comment is a document-level comment carrying the element's WebTarget, so everything the Markdown
// editor does with threads (replies, resolve, the agent's resolve suggestion) works the same here.

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX } from "react";
import type { Access, ParsedDocument, WebTarget } from "@inplan/core";
import { addReply, addWebComment, deleteComment, setResolved } from "../docOps";
import { createRadioWrightAdapter, type PageAdapter } from "./adapter";
import { agentSuggestsResolve, isDangling, pagePins, visibleThreads, webThreads, type FoundBy, type WebThread } from "./pins";

/** Who the review window is about: what it shows (a page's address or a file's path) and its Access mode. */
export interface ReviewSubject {
  /** Short, for the bar. */
  label: string;
  /** The full source, for the tooltip. */
  title: string;
  /** null: the front matter names none, so none is shown. */
  access: Access | null;
}

/** The Access modes as the member reads them (the same words the workspace's tab menu uses). */
export const ACCESS_LABELS: Record<Access, { name: string; hint: string }> = {
  shared: { name: "Shared", hint: "You and the agent can both change it" },
  agent: { name: "Agent only", hint: "The agent works; you watch and comment" },
  user: { name: "User only", hint: "You drive; the agent can look, not act" },
  review: { name: "Review", hint: "You comment; the agent can't change it" },
};

export interface ReviewViewProps {
  doc: ParsedDocument;
  /** What this window is about, shown first in the bar. Absent: nothing (a legacy review document). */
  subject?: ReviewSubject;
  /** "Name <email>" of the human, for the comments they write. */
  author: string;
  readOnly?: boolean;
  readOnlyReason?: string;
  pageStatus?: "loading" | { error: string; retry?: () => void };
  /** Where the page is shown: the iframe's address. Null when the host cannot show this source. */
  pageUrl: string | null;
  /** The origin of that address when it is a RadioWright viewer, which enables picking. Absent: view only. */
  viewerOrigin?: string;
  /** The source shown as is, for "Open without comments" when the page does not load through `pageUrl`. Absent: no such button. */
  fallbackUrl?: string;
  onChange(doc: ParsedDocument): void;
  /** Hand the turn to the agent. Absent: no button. */
  onFinishTurn?: () => void;
  /** Test seam: supply an adapter instead of building the RadioWright one. */
  createAdapter?: (frame: HTMLIFrameElement) => PageAdapter;
}

const sameStates = (a: Record<string, FoundBy>, b: Record<string, FoundBy>): boolean => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
};

/** How long a page gets to report in through the viewer or proxy before it counts as not loading. */
export const PAGE_LOAD_TIMEOUT_MS = 20_000;

/** The untruncated element description, for the tooltip of a label cut short with an ellipsis. */
const fullLabel = (t: WebTarget): string => (t.text ? `<${t.tag}> “${t.text}” · ${t.selector}` : `<${t.tag}> ${t.selector}`);
/** "Name <email>" shows as "Name"; an author that is only "<email>" keeps the address rather than going blank. */
const displayName = (author: string): string => author.replace(/\s*<.*>$/, "") || author.replace(/^<(.*)>$/, "$1");
const label = (t: WebTarget): string => (t.text ? `<${t.tag}> “${t.text.length > 40 ? t.text.slice(0, 40) + "…" : t.text}”` : `<${t.tag}> ${t.selector}`);

export function ReviewView(props: ReviewViewProps): JSX.Element {
  const { doc, author, readOnly, onChange, onFinishTurn } = props;
  // The page failed to load through the viewer or proxy (`failure` says why); "Open without comments"
  // then shows the plain source, view only (`viewOnly`), until the user retries.
  const [failure, setFailure] = useState<string | null>(null);
  const [viewOnly, setViewOnly] = useState(false);
  const [ready, setReady] = useState(false);
  const [reload, setReload] = useState(0);
  const modeHintId = useId();
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const pageUrl = viewOnly && props.fallbackUrl ? props.fallbackUrl : props.pageUrl;
  const viewerOrigin = viewOnly && props.fallbackUrl ? undefined : props.viewerOrigin;
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [adapter, setAdapter] = useState<PageAdapter | null>(null);
  const [mode, setMode] = useState(false);
  const [found, setFound] = useState<Record<string, FoundBy>>({});
  const [activeId, setActiveId] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ target: WebTarget; text: string } | null>(null);
  const [showDangling, setShowDangling] = useState(false);
  const [showResolved, setShowResolved] = useState(false);

  // The latest document, for adapter callbacks that outlive a render.
  const docRef = useRef(doc);
  docRef.current = doc;

  useEffect(() => {
    setFailure(null);
    setReady(false);
    setMode(false);
    setFound({});
    const frame = frameRef.current;
    if (!frame || !pageUrl || viewOnly) { setAdapter(null); return; }
    const a = props.createAdapter ? props.createAdapter(frame) : viewerOrigin ? createRadioWrightAdapter(frame, viewerOrigin) : null;
    setAdapter(a);
    if (!a) return;
    let live = true;
    let failed = false;
    const timer = setTimeout(() => fail("The page did not load with comments in time."), PAGE_LOAD_TIMEOUT_MS);
    function fail(message: string) {
      if (!live) return;
      clearTimeout(timer);
      failed = true;
      setMode(false);
      setReady(false);
      setFailure(message);
    }
    void a.ready.then(() => {
      if (!live) return;
      clearTimeout(timer);
      if (!failed) setReady(true);
    }, () => fail("Could not start commenting on this page."));
    const off = [
      ...(a.onError ? [a.onError((e) => fail(e.message))] : []),
      ...(a.onCancel ? [a.onCancel(() => { if (live) setMode(false); })] : []),
      a.onPick((target) => {
        if (!live || readOnlyRef.current || failed) return;
        // Picking another element while a draft is open moves the draft there, keeping what was typed.
        setDraft((d) => ({ target, text: d?.text ?? "" }));
        setMode(false);
      }),
      a.onPinClick((id) => setActiveId(id)),
      a.onStates((next) => setFound((prev) => (sameStates(prev, next) ? prev : next))),
    ];
    return () => {
      live = false;
      clearTimeout(timer);
      off.forEach((f) => f());
      a.destroy();
    };
    // createAdapter is an injection seam, not a dependency of the iframe lifecycle.
  }, [pageUrl, viewerOrigin, viewOnly, reload]);

  useEffect(() => { if (readOnly) setMode(false); }, [readOnly]);
  useEffect(() => {
    if (!mode) return;
    const cancel = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.preventDefault();
      setMode(false);
    };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [mode]);

  const all = useMemo(() => webThreads(doc, found), [doc, found]);
  const shown = visibleThreads(all, { showDangling, showResolved });
  // Each toggle's count is what turning it on would add under the other filter, so the number matches what appears.
  const detachedShown = all.filter((t) => isDangling(t) && (showResolved || !t.thread.root.resolved)).length;
  const resolvedShown = all.filter((t) => t.thread.root.resolved && (showDangling || !isDangling(t))).length;
  const railRef = useRef<HTMLElement>(null);
  // After a delete, focus moves to the next card (or the rail when none is left) instead of dropping to <body>.
  // `deleted` is the thread being removed: if the next document still has it, the host did not apply
  // the delete, and the pending move is dropped so a later unrelated change can't steal focus.
  const focusAfterDelete = useRef<{ deleted: string; next: string | null } | null>(null);
  useLayoutEffect(() => {
    const pending = focusAfterDelete.current;
    if (!pending) return;
    focusAfterDelete.current = null;
    if (doc.comments.some((c) => c.id === pending.deleted)) return;
    const next = pending.next;
    const head = next ? railRef.current?.querySelector<HTMLElement>(`[data-comment-id="${next}"] .ap-review-thread-head`) : null;
    (head ?? railRef.current)?.focus();
  }, [doc]);

  useEffect(() => adapter?.setCommentMode(mode && !readOnly), [adapter, mode, readOnly]);
  // Keyed by content, not identity: the page answers every pin update with its states, and a state
  // update that changed nothing must not send the same pins back (that would loop).
  const pinsJson = JSON.stringify(pagePins(all, activeId));
  useEffect(() => adapter?.setPins(JSON.parse(pinsJson)), [adapter, pinsJson]);

  const addComment = () => {
    if (readOnly || !draft || !draft.text.trim()) return;
    const res = addWebComment(doc, draft.target, { text: draft.text.trim(), author });
    onChange(res.doc);
    setDraft(null);
    setActiveId(res.id);
  };

  const canPick = !!adapter && ready && !readOnly && !failure;
  const hint = readOnly ? props.readOnlyReason ?? "This review is read-only."
    : mode ? "Select an element, or press Esc to cancel."
    : failure ? "Commenting is unavailable until the page is ready."
    : props.pageStatus === "loading" || (adapter && !ready) ? "Waiting for the page to load."
    : !pageUrl ? "Open a source before commenting."
    : viewOnly ? "Comments are off for this preview."
    : !canPick ? "Viewing only: this host cannot pick elements on this page." : null;

  return (
    <div className="ap-review-window">
      <div className="ap-review-bar" role="toolbar" aria-label="Review">
        {props.subject && (
          <span className="ap-review-subject-group">
            <span className="ap-review-subject" title={props.subject.title}>{props.subject.label}</span>
            {props.subject.access && (
              <span className="ap-review-access" role="note" title={ACCESS_LABELS[props.subject.access].hint}>
                <span className="ap-visually-hidden">Access: </span>
                {ACCESS_LABELS[props.subject.access].name}
                <span className="ap-visually-hidden">{`. ${ACCESS_LABELS[props.subject.access].hint}.`}</span>
              </span>
            )}
          </span>
        )}
        <button className="ap-textbtn" type="button" aria-pressed={mode && canPick} disabled={!canPick} onClick={() => setMode((m) => !m)} aria-describedby={hint ? modeHintId : undefined}>
          Comment on element
        </button>
        <span id={modeHintId} className="ap-review-hint" aria-live="polite">{hint}</span>
        <button type="button" className={`ap-chip ap-review-filter${showDangling ? " on" : ""}`} aria-pressed={showDangling} onClick={() => setShowDangling((v) => !v)}>
          Show detached ({detachedShown})
        </button>
        <button type="button" className={`ap-chip ap-review-filter${showResolved ? " on" : ""}`} aria-pressed={showResolved} onClick={() => setShowResolved((v) => !v)}>
          Show resolved ({resolvedShown})
        </button>
        <span className="ap-review-spacer" />
        {onFinishTurn && !readOnly && (
          <button className="ap-textbtn" type="button" onClick={onFinishTurn}>
            Finish turn
          </button>
        )}
      </div>
      <div className="ap-review-main">
        <div className="ap-review-page">
          {failure && !viewOnly && (
            <div className="ap-review-note ap-review-fail" role="alert">
              <span>{failure}</span>
              <button className="ap-textbtn" type="button" onClick={() => setReload((n) => n + 1)}>Retry</button>
              {props.fallbackUrl && (
                <button className="ap-textbtn" type="button" onClick={() => setViewOnly(true)}>
                  Open without comments
                </button>
              )}
            </div>
          )}
          {viewOnly && (
            <div className="ap-review-note">
              <span>Viewing only: comments are off for this page.</span>
              <button
                className="ap-textbtn"
                type="button"
                onClick={() => {
                  setViewOnly(false);
                  setFailure(null);
                }}
              >
                Try again with comments
              </button>
            </div>
          )}
          {pageUrl ? (
            <iframe key={reload} ref={frameRef} title="Reviewed page" src={pageUrl} />
          ) : props.pageStatus === "loading" ? (
            <p className="ap-review-empty ap-review-loading" role="status"><span className="ap-spinner-sm" aria-hidden="true" /> Loading source preview…</p>
          ) : (
            <div className="ap-review-empty" role="alert">
              <p>{props.pageStatus?.error ?? "This page cannot be shown here."}</p>
              {props.pageStatus?.retry && <button className="ap-textbtn" type="button" onClick={props.pageStatus.retry}>Retry</button>}
            </div>
          )}
        </div>
        <aside className="ap-review-rail" aria-label="Comments" ref={railRef} tabIndex={-1}>
          {draft && (
            <div className="ap-review-card ap-review-draft">
              <div className="ap-review-target" title={fullLabel(draft.target)}>New comment on {label(draft.target)}</div>
              {readOnly && <p className="ap-review-hint" role="status">Your draft is kept. You can add it when the turn is back with you.</p>}
              <textarea
                autoFocus
                readOnly={readOnly}
                className="ap-profile-input"
                aria-label="Comment text"
                placeholder="Write a comment (⌘/Ctrl+Enter to add)"
                value={draft.text}
                onChange={(e) => setDraft({ ...draft, text: e.target.value })}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    addComment();
                  }
                  // Escape closes an empty draft only; typed text needs Cancel, so it is never lost by accident.
                  if (e.key === "Escape" && !draft.text.trim() && !readOnly) setDraft(null);
                }}
              />
              <div className="ap-review-actions">
                <button className="ap-textbtn" type="button" onClick={addComment} disabled={readOnly || !draft.text.trim()}>
                  Add comment
                </button>
                <button className="ap-textbtn" type="button" onClick={() => setDraft(null)}>
                  Cancel
                </button>
              </div>
            </div>
          )}
          {shown.length === 0 && !draft && <p className="ap-review-empty">{all.length
            ? `No comments match these filters. ${all.length} hidden.`
            : canPick ? "No comments yet. Choose Comment on element, then select an element." : "No comments yet."}</p>}
          {shown.map((t) => (
            <ThreadCard
              key={t.thread.root.id}
              t={t}
              active={t.thread.root.id === activeId}
              readOnly={readOnly}
              onSelect={() => {
                setActiveId(t.thread.root.id);
                adapter?.focus(t.thread.root.id);
              }}
              onReply={(text) => onChange(addReply(docRef.current, t.thread.root.id, text, author).doc)}
              onResolved={(v) => onChange(setResolved(docRef.current, t.thread.root.id, v))}
              onDelete={() => {
                const i = shown.findIndex((x) => x.thread.root.id === t.thread.root.id);
                focusAfterDelete.current = { deleted: t.thread.root.id, next: (shown[i + 1] ?? shown[i - 1])?.thread.root.id ?? null };
                onChange(deleteComment(docRef.current, t.thread.root.id));
              }}
            />
          ))}
        </aside>
      </div>
    </div>
  );
}

function ThreadCard(p: {
  t: WebThread;
  active: boolean;
  readOnly?: boolean;
  onSelect(): void;
  onReply(text: string): void;
  onResolved(v: boolean): void;
  onDelete(): void;
}): JSX.Element {
  const { t } = p;
  const root = t.thread.root;
  const [reply, setReply] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const deleteButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (p.readOnly) setConfirmDelete(false); }, [p.readOnly]);
  const cancelDelete = () => { setConfirmDelete(false); deleteButton.current?.focus(); };
  const submitReply = () => {
    const text = reply.trim();
    if (!text || p.readOnly) return;
    p.onReply(text);
    setReply("");
  };
  const dangling = isDangling(t);
  return (
    <div className={`ap-review-card${p.active ? " active" : ""}${dangling ? " dangling" : ""}${root.resolved ? " resolved" : ""}`} data-comment-id={root.id}>
      <button className="ap-review-thread-head" type="button" onClick={p.onSelect}>
        <span className="ap-review-n">{t.n}</span>
        <span className="ap-review-target" title={fullLabel(t.target)}>{label(t.target)}</span>
        {dangling && <span className="ap-review-badge">Detached</span>}
        {t.found === "text" && <span className="ap-review-badge">Found by text</span>}
      </button>
      <p className="ap-review-text">
        <strong>{displayName(root.author)}</strong> {root.text}
      </p>
      {t.thread.replies.map((r) => (
        <p key={r.id} className="ap-review-text ap-review-reply">
          <strong>{displayName(r.author)}</strong> {r.text}
        </p>
      ))}
      {agentSuggestsResolve(t) && !root.resolved && <div className="ap-review-badge">Agent suggests resolving</div>}
      {!p.readOnly && (
        <>
          <form className="ap-review-actions ap-review-reply-form" onSubmit={(e) => { e.preventDefault(); submitReply(); }}>
            <textarea className="ap-profile-input" rows={1} aria-label={`Reply to comment ${t.n}`} value={reply} placeholder="Write a reply (⌘/Ctrl+Enter to send)"
              onChange={(e) => setReply(e.target.value)}
              onKeyDown={(e) => {
                // Same convention as the new-comment composer: Enter is a new line, ⌘/Ctrl+Enter sends.
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  submitReply();
                }
              }} />
            <button className="ap-textbtn" type="submit" disabled={!reply.trim()}>Reply</button>
          </form>
          <div className="ap-review-actions">
            <button className="ap-textbtn" type="button" onClick={() => p.onResolved(!root.resolved)}>
              {root.resolved ? "Reopen" : "Resolve"}
            </button>
            <button className="ap-textbtn ap-review-delete" type="button" ref={deleteButton}
              onClick={() => setConfirmDelete(true)} aria-label={`Delete thread ${t.n}`} aria-expanded={confirmDelete}>Delete</button>
          </div>
          {confirmDelete && (
            <div className="ap-review-confirm" onKeyDown={(e) => { if (e.key === "Escape") cancelDelete(); }}>
              <p>Delete this thread and all its replies?</p>
              <div className="ap-review-actions">
                <button className="ap-textbtn" type="button" autoFocus onClick={cancelDelete}>Cancel</button>
                <button className="ap-textbtn ap-review-delete" type="button" onClick={p.onDelete}>Delete thread</button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
