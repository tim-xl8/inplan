// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Chooses the editor for the document the window opened: a review document (`*.review.html`) gets
// the page review view; anything else gets `children`, the Markdown editor, untouched.

import { useCallback, useEffect, useRef, useState, type JSX, type ReactNode } from "react";
import { isReviewPath, parse, readReviewSrc, serialize, type ParsedDocument } from "@inplan/core";
import { hostApi, type DocPayload, type ProfileState } from "../api";
import { ReviewView } from "./ReviewView";

type Phase = { kind: "checking" } | { kind: "other" } | { kind: "review"; payload: DocPayload };

export function ReviewGate({ children }: { children: ReactNode }): JSX.Element {
  const [phase, setPhase] = useState<Phase>({ kind: "checking" });
  useEffect(() => {
    let live = true;
    hostApi()
      .load()
      .then((payload) => live && setPhase(isReviewPath(payload.path) ? { kind: "review", payload } : { kind: "other" }))
      .catch(() => live && setPhase({ kind: "other" }));
    return () => {
      live = false;
    };
  }, []);
  if (phase.kind === "checking") return <div className="ap-app" />;
  if (phase.kind === "other") return <>{children}</>;
  return <ReviewApp payload={phase.payload} />;
}

const authorOf = (p: ProfileState | null | undefined): string => (p?.user ? (p.user.email ? `${p.user.name} <${p.user.email}>` : p.user.name) : "You");

function ReviewApp({ payload }: { payload: DocPayload }): JSX.Element {
  const api = hostApi();
  const [doc, setDoc] = useState<ParsedDocument | null>(() => safeParse(payload.content));
  const [thinking, setThinking] = useState(payload.agentTurn === true);
  const [page, setPage] = useState<{ url: string | null; viewerOrigin?: string; fallbackUrl?: string } | null>(null);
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

  const src = doc ? readReviewSrc(doc.body) : null;
  useEffect(() => {
    let live = true;
    if (!src) return setPage({ url: null });
    // The host decides how a source is shown; without one the source is framed as is, view only.
    (api.reviewPage ? api.reviewPage(src) : Promise.resolve({ url: /^https?:/i.test(src) ? src : null })).then(
      (r) => live && setPage(r ?? { url: null }),
      () => live && setPage({ url: null }),
    );
    return () => {
      live = false;
    };
  }, [api, src]);

  const onChange = useCallback(
    (next: ParsedDocument) => {
      setDoc(next);
      void api.save(serialize(next), { kind: "backup", cadence: "turn" });
    },
    [api],
  );

  const finishTurn = useCallback(() => {
    if (!docRef.current) return;
    void api.save(serialize(docRef.current), { kind: "canonical", cadence: "turn" });
    setThinking(true);
  }, [api]);

  if (!doc) return <div className="ap-app ap-review-empty">This review document could not be read.</div>;
  return (
    <div className="ap-app">
      {thinking && <div className="ap-review-thinking">Agent is thinking…</div>}
      <ReviewView
        doc={doc}
        author={authorOf(profile)}
        readOnly={payload.readOnly === true || thinking}
        pageUrl={page?.url ?? null}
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
