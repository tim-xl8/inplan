// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The editor for a review document: the reviewed page on the left (an iframe the page adapter
// drives), the comment rail on the right. Picking an element opens a composer in the rail; the new
// comment is a document-level comment carrying the element's WebTarget, so everything the Markdown
// editor does with threads (replies, resolve, the agent's resolve suggestion) works the same here.

import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import type { ParsedDocument, WebTarget } from "@inplan/core";
import { addReply, addWebComment, deleteComment, setResolved } from "../docOps";
import { createRadioWrightAdapter, type PageAdapter } from "./adapter";
import { agentSuggestsResolve, counts, isDangling, pagePins, visibleThreads, webThreads, type FoundBy, type WebThread } from "./pins";

export interface ReviewViewProps {
  doc: ParsedDocument;
  /** "Name <email>" of the human, for the comments they write. */
  author: string;
  readOnly?: boolean;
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

const label = (t: WebTarget): string => (t.text ? `<${t.tag}> “${t.text.length > 40 ? t.text.slice(0, 40) + "…" : t.text}”` : `<${t.tag}> ${t.selector}`);

export function ReviewView(props: ReviewViewProps): JSX.Element {
  const { doc, author, readOnly, onChange, onFinishTurn } = props;
  // The page failed to load through the viewer or proxy (`failure` says why); "Open without comments"
  // then shows the plain source, view only (`viewOnly`), until the user retries.
  const [failure, setFailure] = useState<string | null>(null);
  const [viewOnly, setViewOnly] = useState(false);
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
    const frame = frameRef.current;
    if (!frame || !pageUrl) return;
    const a = props.createAdapter ? props.createAdapter(frame) : viewerOrigin ? createRadioWrightAdapter(frame, viewerOrigin) : null;
    setAdapter(a);
    if (!a) return;
    // No word from the page in time (a hung server, a page that never ran the picker) is a failure too.
    const timer = setTimeout(() => setFailure("The page did not load with comments in time."), PAGE_LOAD_TIMEOUT_MS);
    void a.ready.then(() => {
      clearTimeout(timer);
      setFailure(null);
    });
    const off = [
      ...(a.onError ? [a.onError((e) => setFailure(e.message))] : []),
      a.onPick((target) => {
        setDraft({ target, text: "" });
        setMode(false);
      }),
      a.onPinClick((id) => setActiveId(id)),
      a.onStates((next) => setFound((prev) => (sameStates(prev, next) ? prev : next))),
    ];
    return () => {
      clearTimeout(timer);
      off.forEach((f) => f());
      a.destroy();
      setAdapter(null);
    };
    // The adapter is tied to the iframe and where it points, not to the document or render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageUrl, viewerOrigin, viewOnly]);

  const all = useMemo(() => webThreads(doc, found), [doc, found]);
  const shown = visibleThreads(all, { showDangling, showResolved });
  const stats = counts(all);

  useEffect(() => adapter?.setCommentMode(mode && !readOnly), [adapter, mode, readOnly]);
  // Keyed by content, not identity: the page answers every pin update with its states, and a state
  // update that changed nothing must not send the same pins back (that would loop).
  const pinsJson = JSON.stringify(pagePins(all, activeId));
  useEffect(() => adapter?.setPins(JSON.parse(pinsJson)), [adapter, pinsJson]);

  const addComment = () => {
    if (!draft || !draft.text.trim()) return;
    const res = addWebComment(doc, draft.target, { text: draft.text.trim(), author });
    onChange(res.doc);
    setDraft(null);
    setActiveId(res.id);
  };

  const canPick = !!adapter && !readOnly;

  return (
    <div className="ap-review">
      <div className="ap-review-bar" role="toolbar" aria-label="Review">
        <button type="button" aria-pressed={mode} disabled={!canPick} onClick={() => setMode((m) => !m)} title="Comment on an element of the page">
          {mode ? "Pick an element…" : "Comment"}
        </button>
        <label>
          <input type="checkbox" checked={showDangling} onChange={(e) => setShowDangling(e.target.checked)} /> Detached ({stats.dangling})
        </label>
        <label>
          <input type="checkbox" checked={showResolved} onChange={(e) => setShowResolved(e.target.checked)} /> Resolved ({stats.resolved})
        </label>
        <span className="ap-review-spacer" />
        {onFinishTurn && !readOnly && (
          <button type="button" onClick={onFinishTurn}>
            Finish turn
          </button>
        )}
      </div>
      <div className="ap-review-main">
        <div className="ap-review-page">
          {failure && !viewOnly && (
            <div className="ap-review-note ap-review-fail" role="alert">
              <span>{failure}</span>
              {props.fallbackUrl && (
                <button type="button" onClick={() => setViewOnly(true)}>
                  Open without comments
                </button>
              )}
            </div>
          )}
          {viewOnly && (
            <div className="ap-review-note">
              <span>Viewing only: comments are off for this page.</span>
              <button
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
            <iframe ref={frameRef} title="Reviewed page" src={pageUrl} />
          ) : (
            <p className="ap-review-empty">This page cannot be shown here.</p>
          )}
          {pageUrl && !viewerOrigin && !props.createAdapter && !viewOnly && <p className="ap-review-note">Viewing only: this host cannot pick elements on this page.</p>}
        </div>
        <aside className="ap-review-rail" aria-label="Comments">
          {draft && (
            <div className="ap-review-card ap-review-draft">
              <div className="ap-review-target">New comment on {label(draft.target)}</div>
              <textarea
                autoFocus
                aria-label="Comment text"
                value={draft.text}
                onChange={(e) => setDraft({ ...draft, text: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) addComment();
                  if (e.key === "Escape") setDraft(null);
                }}
              />
              <div className="ap-review-actions">
                <button type="button" onClick={addComment} disabled={!draft.text.trim()}>
                  Add comment
                </button>
                <button type="button" onClick={() => setDraft(null)}>
                  Cancel
                </button>
              </div>
            </div>
          )}
          {shown.length === 0 && !draft && <p className="ap-review-empty">No comments yet. Choose Comment, then click an element.</p>}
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
              onDelete={() => onChange(deleteComment(docRef.current, t.thread.root.id))}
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
  const dangling = isDangling(t);
  return (
    <div className={`ap-review-card${p.active ? " active" : ""}${dangling ? " dangling" : ""}${root.resolved ? " resolved" : ""}`} data-comment-id={root.id}>
      <button type="button" className="ap-review-head" onClick={p.onSelect}>
        <span className="ap-review-n">{t.n}</span>
        <span className="ap-review-target">{label(t.target)}</span>
        {dangling && <span className="ap-review-badge">Detached</span>}
        {t.found === "text" && <span className="ap-review-badge">Found by text</span>}
      </button>
      <p className="ap-review-text">
        <strong>{root.author.replace(/\s*<.*>$/, "")}</strong> {root.text}
      </p>
      {t.thread.replies.map((r) => (
        <p key={r.id} className="ap-review-text ap-review-reply">
          <strong>{r.author.replace(/\s*<.*>$/, "")}</strong> {r.text}
        </p>
      ))}
      {agentSuggestsResolve(t) && !root.resolved && <div className="ap-review-badge">Agent suggests resolving</div>}
      {!p.readOnly && (
        <div className="ap-review-actions">
          <input
            aria-label={`Reply to comment ${t.n}`}
            value={reply}
            placeholder="Reply"
            onChange={(e) => setReply(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && reply.trim()) {
                p.onReply(reply.trim());
                setReply("");
              }
            }}
          />
          <button type="button" onClick={() => p.onResolved(!root.resolved)}>
            {root.resolved ? "Reopen" : "Resolve"}
          </button>
          <button type="button" onClick={p.onDelete} aria-label={`Delete comment ${t.n}`}>
            Delete
          </button>
        </div>
      )}
    </div>
  );
}
