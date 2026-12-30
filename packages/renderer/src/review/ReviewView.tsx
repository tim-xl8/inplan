// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The editor for a review document: the reviewed page on the left (an iframe the page adapter
// drives), the comment rail on the right. Picking an element opens a composer in the rail; the new
// comment is a document-level comment carrying the element's WebTarget, so everything the Markdown
// editor does with threads (replies, resolve, the agent's resolve suggestion) works the same here.

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX } from "react";
import type { ParsedDocument, WebTarget } from "@inplan/core";
import { USER_AUTHOR } from "../author";
import { useT } from "../i18n";
import { addReply, addWebComment, deleteComment, setResolved } from "../docOps";
import type { ViewMode } from "../api";
import { createRadioWrightAdapter, type PageAdapter, type PickerLabels } from "./adapter";
import { usePageEditing } from "./PageEditing";
import { agentSuggestsResolve, filterCounts, isDangling, pagePins, visibleThreads, webThreads, type FoundBy, type WebThread } from "./pins";

export interface ReviewViewProps {
  doc: ParsedDocument;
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
  /** What the host's own control shows (Api.viewMode); absent: the page and its comments. */
  view?: ViewMode | null;
  /** The views this page can have, for that control. */
  onViews?: (views: ViewMode[]) => void;
  /** For a host that closes the window: see ViewModeController.onSettle. */
  onSettle?: (settle: () => Promise<void>) => () => void;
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
/** What can be commented on in part, by its tag. */
const MEDIA = new Map([["img", "image"], ["svg", "graphic"], ["canvas", "graphic"], ["video", "video"]] as const);
const percent = (n: number): string => `${Math.round(Math.min(1, Math.max(0, n)) * 100)}%`;
const two = (n: number): string => String(Math.floor(n)).padStart(2, "0");
const clock = (s: number): string => (s < 3600 ? `${Math.floor(s / 60)}:${two(s % 60)}` : `${Math.floor(s / 3600)}:${two((s % 3600) / 60)}:${two(s % 60)}`);

/** The words the picker draws on the page, from the catalog: the page has no `useT`. */
const pickerLabels = (tr: ReturnType<typeof useT>): PickerLabels => ({
  smaller: tr("review.picker.smaller"),
  larger: tr("review.picker.larger"),
  wholeImage: tr("review.picker.wholeImage"),
  wholeGraphic: tr("review.picker.wholeGraphic"),
  wholeVideo: tr("review.picker.wholeVideo"),
  pin: tr("review.picker.pin", { n: "{n}" }),
});

/** What a comment is on, in words. */
function describe(t: WebTarget, tr: ReturnType<typeof useT>): string {
  const kind = MEDIA.get(t.tag as "img");
  if (!kind || !(t.part || t.whole)) return label(t);
  const what = tr(`review.${kind}`);
  if (!t.part) return tr("review.wholeOf", { what });
  const { x, y, w, h } = t.part;
  const spot = tr("review.partOf", { x: percent(x + w / 2), y: percent(y + h / 2), what });
  return t.at === undefined ? spot : tr("review.atMoment", { what: spot, time: clock(t.at) });
}
/** The picture of a part of an image, a graphic or a video, or of the whole of one, before those words. A ring, the mark
 *  drawn on the page, until a part's has come or where it cannot be made (an image that may not be read). */
function Thumb({ target: t, thumb }: { target: WebTarget; thumb: string | undefined }): JSX.Element | null {
  if (!MEDIA.has(t.tag as "img") || !(t.part || (t.whole && thumb))) return null;
  return thumb ? <img className={t.part ? "ap-review-thumb" : "ap-review-thumb whole"} src={thumb} alt="" /> : <span className="ap-review-thumb" aria-hidden="true" />;
}

const label = (t: WebTarget): string => (t.text ? `<${t.tag}> “${t.text.length > 40 ? t.text.slice(0, 40) + "…" : t.text}”` : `<${t.tag}> ${t.selector}`);

export function ReviewView(props: ReviewViewProps): JSX.Element {
  const { doc, author, readOnly, onChange, onFinishTurn } = props;
  const tr = useT();
  // Read inside the page's effect, which must not restart when the locale does.
  const trRef = useRef(tr);
  trRef.current = tr;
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
  const [draft, setDraft] = useState<{ target: WebTarget; thumb?: string; text: string } | null>(null);
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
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
    const timer = setTimeout(() => fail(trRef.current("review.failTimeout")), PAGE_LOAD_TIMEOUT_MS);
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
    }, () => fail(trRef.current("review.failStart")));
    const off = [
      ...(a.onError ? [a.onError((e) => fail(e.message))] : []),
      ...(a.onCancel ? [a.onCancel(() => { if (live) setMode(false); })] : []),
      a.onPick((target, thumb) => {
        if (!live || readOnlyRef.current || failed) return;
        // Picking another element while a draft is open moves the draft there, keeping what was typed.
        setDraft((d) => ({ target, thumb, text: d?.text ?? "" }));
        setMode(false);
      }),
      a.onPinClick((id) => setActiveId(id)),
      ...(a.onThumbs ? [a.onThumbs((next) => setThumbs((all) => ({ ...all, ...next })))] : []),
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

  useEffect(() => { if (readOnly) { setMode(false); setConfirmingId(null); } }, [readOnly]);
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
  // A thread whose delete confirmation is open stays listed even if a filter would now hide it (its
  // element just went missing, say), so a destructive prompt never vanishes without an answer.
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const filtered = visibleThreads(all, { showDangling, showResolved });
  const shown = confirmingId && !filtered.some((t) => t.thread.root.id === confirmingId)
    ? all.filter((t) => filtered.includes(t) || t.thread.root.id === confirmingId)
    : filtered;
  // Each toggle's count is what turning it on would add under the other filter, so the number matches what appears.
  const { detached: detachedShown, resolved: resolvedShown } = filterCounts(all, { showDangling, showResolved });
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

  const { view, toolbar, source, finish, closing } = usePageEditing({ adapter, view: props.view ?? null, paused: readOnly ? "locked" : mode ? "picking" : null, doc, docRef, author, onChange, onFinishTurn, onViews: props.onViews, onSettle: props.onSettle });
  const reading = view === "read";
  // The comments are not on screen while reading, nor beside the source: no picking, and nothing that acts on their list.
  const commenting = !reading && source === null;
  useEffect(() => { if (!commenting) setMode(false); }, [commenting]);
  useEffect(() => adapter?.setCommentMode(mode && !readOnly), [adapter, mode, readOnly]);
  // Read at each render, so a change of language reaches a page that is open.
  const labelsJson = JSON.stringify(pickerLabels(tr));
  useEffect(() => adapter?.setLabels?.(JSON.parse(labelsJson)), [adapter, labelsJson]);
  // Keyed by content, not identity: the page answers every pin update with its states, and a state
  // update that changed nothing must not send the same pins back (that would loop).
  const pinsJson = JSON.stringify(reading ? [] : pagePins(all, activeId));
  useEffect(() => adapter?.setPins(JSON.parse(pinsJson)), [adapter, pinsJson]);

  const addComment = () => {
    if (readOnly || !draft || !draft.text.trim()) return;
    const res = addWebComment(doc, draft.target, { text: draft.text.trim(), author });
    onChange(res.doc);
    setDraft(null);
    setActiveId(res.id);
  };

  const canPick = !!adapter && ready && !readOnly && !failure;
  const hint = readOnly ? props.readOnlyReason ?? tr("review.hintReadOnly")
    : mode ? tr("review.hintPick")
    : failure ? tr("review.hintFailed")
    : props.pageStatus === "loading" || (adapter && !ready) ? tr("review.hintWaiting")
    : !pageUrl ? tr("review.hintOpenSource")
    : viewOnly ? tr("review.hintOff")
    : !canPick ? tr("review.hintViewOnly") : null;

  return (
    <div className="ap-review-window">
      {!reading && <div className="ap-review-bar" role="toolbar" aria-label={tr("review.toolbar")}>
        {commenting && <>
        <button className="ap-textbtn" type="button" aria-pressed={mode && canPick} disabled={!canPick} onClick={() => setMode((m) => !m)} aria-describedby={hint ? modeHintId : undefined}>
          {tr("review.commentOnElement")}
        </button>
        <span id={modeHintId} className="ap-review-hint" aria-live="polite">{hint}</span>
        <button type="button" className={`ap-chip ap-review-filter${showDangling ? " on" : ""}`} aria-pressed={showDangling} onClick={() => setShowDangling((v) => !v)}>
          {tr("review.showDetached", { n: detachedShown })}
        </button>
        <button type="button" className={`ap-chip ap-review-filter${showResolved ? " on" : ""}`} aria-pressed={showResolved} onClick={() => setShowResolved((v) => !v)}>
          {tr("review.showResolved", { n: resolvedShown })}
        </button>
        </>}
        <span className="ap-review-spacer" />
        {onFinishTurn && !readOnly && (
          <button className="ap-textbtn" type="button" onClick={finish} aria-disabled={closing} aria-busy={closing}>
            {tr("review.finishTurn")}
          </button>
        )}
      </div>}
      {toolbar}
      <div className="ap-review-main">
        <div className="ap-review-page">
          {failure && !viewOnly && (
            <div className="ap-review-note ap-review-fail" role="alert">
              <span>{failure}</span>
              <button className="ap-textbtn" type="button" onClick={() => setReload((n) => n + 1)}>{tr("review.retry")}</button>
              {props.fallbackUrl && (
                <button className="ap-textbtn" type="button" onClick={() => setViewOnly(true)}>
                  {tr("review.openWithout")}
                </button>
              )}
            </div>
          )}
          {viewOnly && (
            <div className="ap-review-note">
              <span>{tr("review.viewingOnly")}</span>
              <button
                className="ap-textbtn"
                type="button"
                onClick={() => {
                  setViewOnly(false);
                  setFailure(null);
                }}
              >
                {tr("review.tryAgainWithComments")}
              </button>
            </div>
          )}
          {pageUrl ? (
            <iframe key={reload} ref={frameRef} title={tr("review.pageTitle")} src={pageUrl} />
          ) : props.pageStatus === "loading" ? (
            <p className="ap-review-empty ap-review-loading" role="status"><span className="ap-spinner-sm" aria-hidden="true" /> {tr("review.loadingSource")}</p>
          ) : (
            <div className="ap-review-empty" role="alert">
              <p>{props.pageStatus?.error ?? tr("review.cannotShow")}</p>
              {props.pageStatus?.retry && <button className="ap-textbtn" type="button" onClick={props.pageStatus.retry}>{tr("review.retry")}</button>}
            </div>
          )}
        </div>
        {source}
        {/* Out of sight, not gone: a comment or a reply half written is still there, and a host that closes the window sees it. */}
        <aside hidden={!commenting} className="ap-review-rail" aria-label={tr("review.rail")} ref={railRef} tabIndex={-1}>
          {draft && (
            <div className="ap-review-card ap-review-draft">
              <div className="ap-review-target" title={fullLabel(draft.target)}><Thumb target={draft.target} thumb={draft.thumb} />{tr("review.newCommentOn", { target: describe(draft.target, tr) })}</div>
              {readOnly && <p className="ap-review-hint" role="status">{tr("review.draftKept")}</p>}
              {!readOnly && failure && <p className="ap-review-hint" role="status">{tr("review.draftPageDown")}</p>}
              <textarea
                autoFocus
                readOnly={readOnly}
                className="ap-profile-input"
                aria-label={tr("review.commentText")}
                placeholder={tr("review.commentPlaceholder")}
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
                  {tr("review.addComment")}
                </button>
                <button className="ap-textbtn" type="button" onClick={() => setDraft(null)}>
                  {tr("review.cancel")}
                </button>
              </div>
            </div>
          )}
          {shown.length === 0 && !draft && <p className="ap-review-empty">{all.length
            ? tr("review.noMatch", { n: all.length })
            : canPick ? tr("review.noneYetPick") : tr("review.noneYet")}</p>}
          {shown.map((t) => (
            <ThreadCard
              thumb={thumbs[t.thread.root.id]}
              key={t.thread.root.id}
              t={t}
              active={t.thread.root.id === activeId}
              readOnly={readOnly}
              confirmDelete={confirmingId === t.thread.root.id}
              onConfirmDelete={(open) => setConfirmingId(open ? t.thread.root.id : null)}
              onSelect={() => {
                setActiveId(t.thread.root.id);
                adapter?.focus(t.thread.root.id);
              }}
              onReply={(text) => onChange(addReply(docRef.current, t.thread.root.id, text, author).doc)}
              onResolved={(v) => onChange(setResolved(docRef.current, t.thread.root.id, v))}
              onDelete={() => {
                const i = shown.findIndex((x) => x.thread.root.id === t.thread.root.id);
                setConfirmingId(null);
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
  thumb: string | undefined;
  active: boolean;
  readOnly?: boolean;
  confirmDelete: boolean;
  onConfirmDelete(open: boolean): void;
  onSelect(): void;
  onReply(text: string): void;
  onResolved(v: boolean): void;
  onDelete(): void;
}): JSX.Element {
  const { t } = p;
  const tr = useT();
  const root = t.thread.root;
  const [reply, setReply] = useState("");
  const { confirmDelete } = p;
  const deleteButton = useRef<HTMLButtonElement>(null);
  const cancelDelete = () => { p.onConfirmDelete(false); deleteButton.current?.focus(); };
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
        <span className="ap-review-target" title={fullLabel(t.target)}><Thumb target={t.target} thumb={p.thumb} />{describe(t.target, tr)}</span>
        {dangling && <span className="ap-review-badge">{tr("review.badgeDetached")}</span>}
        {t.found === "text" && <span className="ap-review-badge">{tr("review.badgeFoundByText")}</span>}
      </button>
      <p className="ap-review-text">
        <strong>{root.author === USER_AUTHOR ? tr("review.authorYou") : displayName(root.author)}</strong> {root.text}
      </p>
      {t.thread.replies.map((r) => (
        <p key={r.id} className="ap-review-text ap-review-reply">
          <strong>{r.author === USER_AUTHOR ? tr("review.authorYou") : displayName(r.author)}</strong> {r.text}
        </p>
      ))}
      {agentSuggestsResolve(t) && !root.resolved && <div className="ap-review-badge">{tr("review.agentSuggests")}</div>}
      {!p.readOnly && (
        <>
          <form className="ap-review-actions ap-review-reply-form" onSubmit={(e) => { e.preventDefault(); submitReply(); }}>
            <textarea className="ap-profile-input" rows={1} aria-label={tr("review.replyLabel", { n: t.n })} value={reply} placeholder={tr("review.replyPlaceholder")}
              onChange={(e) => setReply(e.target.value)}
              onKeyDown={(e) => {
                // Same convention as the new-comment composer: Enter is a new line, ⌘/Ctrl+Enter sends.
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  submitReply();
                }
              }} />
            <button className="ap-textbtn" type="submit" disabled={!reply.trim()}>{tr("review.reply")}</button>
          </form>
          <div className="ap-review-actions">
            <button className="ap-textbtn" type="button" onClick={() => p.onResolved(!root.resolved)}>
              {root.resolved ? tr("review.reopen") : tr("review.resolve")}
            </button>
            <button className="ap-textbtn ap-review-delete" type="button" ref={deleteButton}
              onClick={() => p.onConfirmDelete(true)} aria-label={tr("review.deleteThreadLabel", { n: t.n })} aria-expanded={confirmDelete}>{tr("review.deleteThread")}</button>
          </div>
          {confirmDelete && (
            <div className="ap-review-confirm" onKeyDown={(e) => { if (e.key === "Escape") cancelDelete(); }}>
              <p>{tr("review.deleteConfirm")}</p>
              <div className="ap-review-actions">
                <button className="ap-textbtn" type="button" autoFocus onClick={cancelDelete}>{tr("review.cancel")}</button>
                <button className="ap-textbtn ap-review-delete" type="button" onClick={p.onDelete}>{tr("review.deleteYes")}</button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
