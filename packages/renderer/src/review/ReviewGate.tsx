// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Chooses the editor for the document the window opened: a review document (`*.review.html`) gets
// the page review view; anything else gets `children`, the Markdown editor, untouched.

import { useCallback, useEffect, useRef, useState, type JSX, type ReactNode } from "react";
import { LogEventType, isReviewPath, parse, readReviewSrc, serialize, type ParsedDocument } from "@inplan/core";
import { AgentThinking } from "../AgentThinking";
import { hostApi, type Api, type DocPayload, type ProfileState, type ViewMode } from "../api";
import { USER_AUTHOR } from "../author";
import { useT } from "../i18n";
import { ReviewView } from "./ReviewView";
import { useHostView } from "../viewMode";

type Phase = { kind: "checking" } | { kind: "failed" } | { kind: "other" } | { kind: "review"; payload: DocPayload };

export function ReviewGate({ children }: { children: ReactNode }): JSX.Element {
  const t = useT();
  const [phase, setPhase] = useState<Phase>({ kind: "checking" });
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let live = true;
    void Promise.resolve().then(() => hostApi().load())
      .then((payload) => live && setPhase(isReviewPath(payload.path) ? { kind: "review", payload } : { kind: "other" }))
      .catch(() => live && setPhase({ kind: "failed" }));
    return () => {
      live = false;
    };
  }, [attempt]);
  if (phase.kind === "checking") return <div className="ap-app"><p className="ap-review-empty ap-review-loading" role="status"><span className="ap-spinner-sm" aria-hidden="true" /> {t("review.opening")}</p></div>;
  const reload = () => { setPhase({ kind: "checking" }); retry((n) => n + 1); };
  if (phase.kind === "failed") return (
    <div className="ap-app ap-review-window">
      <div className="ap-review-empty" role="alert">
        <p>{t("review.openFailed")}</p>
        <button type="button" className="ap-textbtn" onClick={reload}>{t("review.retry")}</button>
      </div>
    </div>
  );
  if (phase.kind === "other") return <>{children}</>;
  // Keyed by attempt: a reload remounts the window from the payload it just read.
  return <ReviewApp key={attempt} payload={phase.payload} onReload={reload} />;
}

const authorOf = (p: ProfileState | null | undefined): string => (p?.user ? (p.user.email ? `${p.user.name} <${p.user.email}>` : p.user.name) : USER_AUTHOR);

type Page = NonNullable<Awaited<ReturnType<NonNullable<Api["reviewPage"]>>>>;
/** Why the page could not be shown, as a catalog code: translated when rendered, so it follows a locale change. */
type PageError = "errPage" | "errFile" | "errPrepare";
type PageResult = { src: string; attempt: number } & ({ page: Page } | { error: PageError });

function ReviewApp({ payload, onReload }: { payload: DocPayload; onReload: () => void }): JSX.Element {
  const t = useT();
  const api = hostApi();
  const [doc, setDoc] = useState<ParsedDocument | null>(() => safeParse(payload.content));
  const [thinking, setThinking] = useState(payload.agentTurn === true);
  // Saving: the comments are not safe until a save has succeeded, so an unfinished or failed save is
  // shown ("unsaved"), a failed one says what to do, and a turn is handed over only once its save landed.
  const [issue, setIssue] = useState<"backup" | "turn" | null>(null);
  const [saving, setSaving] = useState(0);
  const [finishing, setFinishing] = useState(false);
  const latestSave = useRef(0);
  const finishingRef = useRef(false);
  const [result, setResult] = useState<PageResult | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [profile, setProfile] = useState<ProfileState | null>(() => api.profile?.get() ?? null);
  const docRef = useRef(doc);
  const view = useHostView();
  const onSettle = useCallback((settle: () => Promise<void>) => api.viewMode?.onSettle?.(settle) ?? (() => {}), [api]);
  const onViews = useCallback((views: ViewMode[]) => api.viewMode?.offer?.(views), [api]);
  docRef.current = doc;

  useEffect(() => api.profile?.subscribe(setProfile), [api.profile]);

  // The agent's changes arrive as an external change: new comments, replies, a re-pointed source.
  useEffect(() => {
    const offExternal = api.onExternalChange((p) => {
      const next = safeParse(p.content);
      if (next) setDoc(next);
      setThinking(false);
    });
    const offActive = api.onAgentActive(() => setThinking(false));
    return () => {
      offExternal();
      offActive();
    };
  }, [api]);

  const src = doc ? readReviewSrc(doc.body) : null;
  useEffect(() => {
    setResult(null);
    if (!src) return;
    let live = true;
    const unavailable = (error: PageError) => { if (live) setResult({ src, attempt, error }); };
    // Hosts without a mapping can still frame a web URL without the picker.
    void Promise.resolve().then(() => api.reviewPage ? api.reviewPage(src) : /^https?:/i.test(src) ? { url: src } : null).then(
      (page) => {
        if (!live) return;
        if (page?.url) setResult({ src, attempt, page });
        else unavailable(/^https?:/i.test(src) ? "errPage" : "errFile");
      },
      () => unavailable("errPrepare"),
    );
    return () => { live = false; };
  }, [api, src, attempt]);
  const current = result?.src === src && result.attempt === attempt ? result : null;
  const page = current && "page" in current ? current.page : null;
  const pageStatus = !src ? { error: t("review.noSource") }
    : current && "error" in current ? { error: t(`review.${current.error}`, { src: current.src }), retry: () => setAttempt((n) => n + 1) }
    : !page ? "loading" as const : undefined;

  const persist = useCallback(
    async (next: ParsedDocument, kind: "backup" | "canonical"): Promise<boolean> => {
      const id = ++latestSave.current;
      setSaving((n) => n + 1);
      try {
        await api.save(serialize(next), { kind, cadence: "turn" });
        // A newer save is still on its way: it, not this one, decides whether the page is saved. A
        // failed handoff stays reported until a handoff succeeds; a backup cannot clear it.
        setIssue((cur) => (cur === "turn" && kind === "backup" ? cur : id === latestSave.current ? null : cur));
        return true;
      } catch {
        setIssue((cur) => (cur === "turn" ? cur : kind === "canonical" ? "turn" : "backup"));
        return false;
      } finally {
        setSaving((n) => n - 1);
      }
    },
    [api],
  );

  const locked = thinking || finishing;
  const onChange = useCallback(
    (next: ParsedDocument) => {
      if (payload.readOnly === true || locked) return;
      setDoc(next);
      void persist(next, "backup");
    },
    [payload.readOnly, locked, persist],
  );

  const finishTurn = useCallback(async () => {
    const current = docRef.current;
    if (!current || payload.readOnly === true || thinking || finishingRef.current) return;
    finishingRef.current = true;
    setFinishing(true);
    const saved = await persist(current, "canonical");
    finishingRef.current = false;
    setFinishing(false);
    if (saved) setThinking(true); // the agent has the turn only once its copy is saved
  }, [payload.readOnly, thinking, persist]);

  const retrySave = () => {
    if (issue === "turn") void finishTurn();
    else if (docRef.current) void persist(docRef.current, "backup");
  };

  // A damaged file is not a dead end: the agent's next write replaces it (the external-change listener
  // adopts any readable version), and Reload reads it again after a fix made by hand.
  if (!doc) return (
    <div className="ap-app ap-review-window">
      <div className="ap-review-empty" role="alert">
        <p>{t("review.unreadable")}</p>
        <button type="button" className="ap-textbtn" onClick={onReload}>{t("review.reload")}</button>
      </div>
    </div>
  );
  return (
    <div className="ap-app">
      {thinking && (
        <div className="ap-review-thinking">
          <AgentThinking
            canTakeBack={payload.readOnly !== true}
            onTakeBack={() => {
              setThinking(false);
              void api.logAction(LogEventType.HumanReclaimed);
            }}
          />
        </div>
      )}
      {issue && (
        <div className="ap-review-note ap-review-fail ap-review-savebar" role="alert">
          <span>{t(issue === "turn" ? "review.turnFailed" : "review.saveFailed")}</span>
          <button type="button" className="ap-textbtn" onClick={retrySave}>{t("review.retry")}</button>
        </div>
      )}
      {!issue && saving > 0 && <span className="ap-review-unsaved">{t("status.unsaved")}</span>}
      <ReviewView
        key={src}
        doc={doc}
        author={authorOf(profile)}
        readOnly={payload.readOnly === true || locked}
        {...(thinking ? { readOnlyReason: t("review.pausedReason") } : {})}
        pageUrl={page?.url ?? null}
        {...(pageStatus ? { pageStatus } : {})}
        {...(page?.viewerOrigin ? { viewerOrigin: page.viewerOrigin } : {})}
        {...(page?.fallbackUrl ? { fallbackUrl: page.fallbackUrl } : {})}
        onChange={onChange}
        onFinishTurn={finishTurn}
        view={view}
        onViews={onViews}
        onSettle={onSettle}
      />
    </div>
  );
}

function safeParse(text: string): ParsedDocument | null {
  try {
    return parse(text);
  } catch {
    return null;
  }
}
