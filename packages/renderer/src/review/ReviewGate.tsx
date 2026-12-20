// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Chooses the editor for the document the window opened: a review document (`*.review.html`) or a sidecar
// (`*.inplan.md`) gets the page review view; anything else gets `children`, the Markdown editor, untouched.

import { useCallback, useEffect, useRef, useState, type JSX, type ReactNode } from "react";
import { LogEventType, WEB_SIDECAR_DIR, isReviewPath, isSidecarPath, parse, readReviewSource, readSidecarMeta, serialize, type ParsedDocument } from "@inplan/core";
import { hostApi, type Api, type DocPayload, type ProfileState } from "../api";
import { ReviewView, type ReviewSubject } from "./ReviewView";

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
/** `error` with `retry: false` is a state trying again can't change (the host can't map files; there is no address). */
type PageResult = { src: string; attempt: number } & ({ page: Page } | { error: string; retry: boolean });

const isUrl = (src: string): boolean => /^https?:/i.test(src);
const baseName = (path: string): string => path.replace(/\\/g, "/").split("/").pop() || path;

/** A web page's sidecar: under the workspace's .ap-plan/web/ (the path may be absolute or workspace-relative). */
function isWebSidecar(path: string): boolean {
  const p = path.replace(/\\/g, "/");
  return p.startsWith(WEB_SIDECAR_DIR + "/") || p.includes("/" + WEB_SIDECAR_DIR + "/");
}

/** What the review header says it is about: the sidecar's source (a page's address, or a file's workspace path) and
 *  the Access mode in its front matter. Nothing for a legacy review document, which has neither. */
function subjectOf(path: string, src: string | null, body: string): ReviewSubject | undefined {
  if (!isSidecarPath(path)) return undefined;
  const meta = readSidecarMeta(body);
  const source = meta.source ?? src;
  let label = source ?? baseName(path);
  if (source && isUrl(source)) {
    try {
      const u = new URL(source);
      label = `${u.host}${u.pathname === "/" ? "" : u.pathname}`;
    } catch {
      /* keep the text as written */
    }
  }
  return { label, title: source ?? path, access: meta.access };
}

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
    // A file's sidecar needs the host to map the file to something that can be framed. A host that can't isn't
    // missing the file, and trying again won't change that: say so, and what to do instead, with no Retry.
    if (!isUrl(src) && !api.reviewPage) {
      setResult({ src, attempt, retry: false, error: `This window can't show ${src} itself, so only its comments are here. Open ${src} from the workspace to see it next to them.` });
      return;
    }
    let live = true;
    const unavailable = (error: string) => { if (live) setResult({ src, attempt, error, retry: true }); };
    // Hosts without a mapping can still frame a web URL without the picker.
    void Promise.resolve().then(() => api.reviewPage ? api.reviewPage(src) : { url: src }).then(
      (page) => {
        if (!live) return;
        if (page?.url) setResult({ src, attempt, page });
        else unavailable(isUrl(src)
          ? "This window could not open the source page. Check the address and try again."
          : `Could not open the source file: ${src}. Check that it still exists, then try again.`);
      },
      () => unavailable("Could not prepare the source preview. Try again."),
    );
    return () => { live = false; };
  }, [api, src, attempt]);
  const current = result?.src === src && result.attempt === attempt ? result : null;
  const page = current && "page" in current ? current.page : null;
  // No address: for a web page's sidecar, the front matter's `source:` is the thing to fix, and Retry can't.
  // A web page's sidecar lives under .ap-plan/web/; any other sidecar sits beside its file and names that file.
  const sidecarName = baseName(payload.path);
  const noSource = !isSidecarPath(payload.path) ? "This review has no source. Set a source and reopen the review."
    : isWebSidecar(payload.path)
      ? `This page's comments have no usable address. Edit source: in the front matter of ${sidecarName} to an http(s) URL, then reopen it.`
      : `This file's comments have no usable source. Set source: in the front matter of ${sidecarName} to the file's workspace path, then reopen it.`;
  const pageStatus = !src ? { error: noSource }
    : current && "error" in current ? { error: current.error, ...(current.retry ? { retry: () => setAttempt((n) => n + 1) } : {}) }
    : !page ? "loading" as const : undefined;
  const subject = doc ? subjectOf(payload.path, src, doc.body) : undefined;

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
        {...(subject ? { subject } : {})}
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
