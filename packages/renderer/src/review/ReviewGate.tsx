// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Chooses the editor for the document the window opened: a review document (`*.review.html`) or a sidecar
// (`*.inplan.md`) gets the page review view; anything else gets `children`, the Markdown editor, untouched.

import { useCallback, useEffect, useRef, useState, type JSX, type ReactNode } from "react";
import { LogEventType, isReviewPath, parse, readReviewSource, serialize, type ParsedDocument } from "@inplan/core";
import { hostApi, type Api, type DocPayload, type ProfileState } from "../api";
import { ReviewView } from "./ReviewView";

type Phase = { kind: "checking" } | { kind: "failed" } | { kind: "other" } | { kind: "review"; payload: DocPayload };

export function ReviewGate({ children }: { children: ReactNode }): JSX.Element {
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
  if (phase.kind === "checking") return <div className="ap-app"><p className="ap-review-empty ap-review-loading" role="status"><span className="ap-spinner-sm" aria-hidden="true" /> Opening document…</p></div>;
  if (phase.kind === "failed") return (
    <div className="ap-app ap-review-window">
      <div className="ap-review-empty" role="alert">
        <p>Could not open this document. Try loading it again.</p>
        <button type="button" className="ap-iconbtn ap-review-button" onClick={() => { setPhase({ kind: "checking" }); retry((n) => n + 1); }}>Retry</button>
      </div>
    </div>
  );
  if (phase.kind === "other") return <>{children}</>;
  return <ReviewApp payload={phase.payload} />;
}

const authorOf = (p: ProfileState | null | undefined): string => (p?.user ? (p.user.email ? `${p.user.name} <${p.user.email}>` : p.user.name) : "You");

type Page = NonNullable<Awaited<ReturnType<NonNullable<Api["reviewPage"]>>>>;
type PageResult = { src: string; attempt: number } & ({ page: Page } | { error: string });

function ReviewApp({ payload }: { payload: DocPayload }): JSX.Element {
  const api = hostApi();
  const [doc, setDoc] = useState<ParsedDocument | null>(() => safeParse(payload.content));
  const [thinking, setThinking] = useState(payload.agentTurn === true);
  const [result, setResult] = useState<PageResult | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [profile, setProfile] = useState<ProfileState | null>(() => api.profile?.get() ?? null);
  const docRef = useRef(doc);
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

  const src = doc ? readReviewSource(payload.path, doc.body) : null;
  useEffect(() => {
    setResult(null);
    if (!src) return;
    let live = true;
    const unavailable = (error: string) => { if (live) setResult({ src, attempt, error }); };
    // Hosts without a mapping can still frame a web URL without the picker.
    void Promise.resolve().then(() => api.reviewPage ? api.reviewPage(src) : /^https?:/i.test(src) ? { url: src } : null).then(
      (page) => {
        if (!live) return;
        if (page?.url) setResult({ src, attempt, page });
        else unavailable(/^https?:/i.test(src)
          ? "This window could not open the source page. Check the address and try again."
          : `Could not open the source file: ${src}. Check that it still exists, then try again.`);
      },
      () => unavailable("Could not prepare the source preview. Try again."),
    );
    return () => { live = false; };
  }, [api, src, attempt]);
  const current = result?.src === src && result.attempt === attempt ? result : null;
  const page = current && "page" in current ? current.page : null;
  const pageStatus = !src ? { error: "This review has no source. Set a source and reopen the review." }
    : current && "error" in current ? { error: current.error, retry: () => setAttempt((n) => n + 1) }
    : !page ? "loading" as const : undefined;

  const onChange = useCallback(
    (next: ParsedDocument) => {
      if (payload.readOnly === true || thinking) return;
      setDoc(next);
      void api.save(serialize(next), { kind: "backup", cadence: "turn" });
    },
    [api, payload.readOnly, thinking],
  );

  const finishTurn = useCallback(() => {
    if (!docRef.current || payload.readOnly === true || thinking) return;
    void api.save(serialize(docRef.current), { kind: "canonical", cadence: "turn" });
    setThinking(true);
  }, [api, payload.readOnly, thinking]);

  if (!doc) return <div className="ap-app ap-review-empty">This review document could not be read.</div>;
  return (
    <div className="ap-app">
      {thinking && (
        <div className="ap-thinking ap-review-thinking">
          <span role="status">Agent is thinking…</span>
          {payload.readOnly !== true && <button type="button" className="ap-takeback" onClick={() => {
            setThinking(false);
            void api.logAction(LogEventType.HumanReclaimed);
          }}>Take back control</button>}
        </div>
      )}
      <ReviewView
        key={src}
        doc={doc}
        author={authorOf(profile)}
        readOnly={payload.readOnly === true || thinking}
        {...(thinking ? { readOnlyReason: "Comments are paused while the agent has the turn." } : {})}
        pageUrl={page?.url ?? null}
        {...(pageStatus ? { pageStatus } : {})}
        {...(page?.viewerOrigin ? { viewerOrigin: page.viewerOrigin } : {})}
        {...(page?.fallbackUrl ? { fallbackUrl: page.fallbackUrl } : {})}
        onChange={onChange}
        onFinishTurn={finishTurn}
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
