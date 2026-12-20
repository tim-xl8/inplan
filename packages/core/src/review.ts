// SPDX-License-Identifier: AGPL-3.0-or-later

import type { WebTarget } from "./types";
import { isSidecarPath, readSidecarMeta, SIDECAR_SUFFIX } from "./workspace/sidecar";

/**
 * Review documents: a page (an HTML file or a URL) reviewed with element comments.
 *
 * A review document is an HTML file, `<name>.review.html`. Its body is a small wrapper page that
 * shows the artifact in an iframe; its comments are the usual trailing `<!--inplan vN ... -->` data
 * block, which is a valid HTML comment, so {@link parse} and {@link serialize} work on it unchanged.
 * A comment about an element is a document-level comment carrying a `target` (see WebTarget).
 */

export const REVIEW_SUFFIX = ".review.html";
/** Attribute on the wrapper's iframe that holds the artifact's source, the one place readers look. */
export const REVIEW_SRC_ATTR = "data-inplan-src";

/** A document the page review view opens: a review document (`*.review.html`) or a sidecar (`*.inplan.md`,
 *  workspace/sidecar.ts), whose comments are about the resource it names. */
export function isReviewPath(path: string): boolean {
  return path.toLowerCase().endsWith(REVIEW_SUFFIX) || isSidecarPath(path);
}

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Runtime shape check for a stored or CLI-supplied web target. */
export function isWebTarget(v: unknown): v is WebTarget {
  if (typeof v !== "object" || v === null) return false;
  const t = v as Record<string, unknown>;
  const b = t.box as Record<string, unknown> | undefined;
  return (
    typeof t.tag === "string" && t.tag.length > 0 &&
    typeof t.selector === "string" && t.selector.length > 0 &&
    typeof t.text === "string" &&
    typeof b === "object" && b !== null && num(b.x) && num(b.y) && num(b.w) && num(b.h) &&
    num(t.vw) && num(t.vh) &&
    (t.f === undefined || typeof t.f === "string") &&
    (t.url === undefined || typeof t.url === "string") &&
    (t.title === undefined || typeof t.title === "string")
  );
}

export class ReviewSrcError extends Error {}

/** Accept an http(s) URL or a plain relative/absolute file path; refuse script-bearing schemes. */
export function checkReviewSrc(src: string): string {
  const s = src.trim();
  if (!s) throw new ReviewSrcError("review: --src is empty");
  // Browsers drop tabs and newlines inside URLs, so "java\tscript:" would still run; refuse any control character.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(s)) throw new ReviewSrcError("review: --src contains a control character");
  // "//host/x" loads another host with the page's scheme; ask for an explicit http(s) URL instead.
  if (/^[\\/]{2}/.test(s)) throw new ReviewSrcError("review: --src must be an http(s) URL or a file path, not a protocol-relative URL");
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(s)?.[1]?.toLowerCase();
  if (scheme && scheme !== "http" && scheme !== "https" && !/^[a-z]$/i.test(scheme)) {
    // A single letter is a Windows drive ("C:\..."), not a scheme.
    throw new ReviewSrcError(`review: --src must be an http(s) URL or a file path, not ${scheme}:`);
  }
  return s;
}

const escAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unescAttr = (s: string) => s.replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

/** A readable default title: the last path segment of the source ("a.html"), or the source itself. */
function defaultTitle(src: string): string {
  const last = src.split(/[?#]/)[0]!.split(/[\\/]/).filter(Boolean).pop();
  return last && !/^https?:$/i.test(last) ? last : src;
}

/** The wrapper page for `src`: opens fine in any browser, and the editor reads `src` back from it. */
export function createReviewBody(opts: { src: string; title?: string }): string {
  const src = checkReviewSrc(opts.src);
  const title = opts.title?.trim() || defaultTitle(src);
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<title>${escAttr(title)}</title>`,
    "<style>html,body{margin:0;height:100%}iframe{border:0;width:100%;height:100%;display:block}</style>",
    "</head>",
    "<body>",
    `<iframe ${REVIEW_SRC_ATTR}="${escAttr(src)}" src="${escAttr(src)}" title="${escAttr(title)}"></iframe>`,
    "</body>",
    "</html>",
  ].join("\n");
}

const SRC_RE = new RegExp(`${REVIEW_SRC_ATTR}="([^"]*)"`);

/** The artifact source a review document's body points at, or null when it has none. */
export function readReviewSrc(body: string): string | null {
  const m = SRC_RE.exec(body);
  return m ? unescAttr(m[1]!) : null;
}

/** The body with its source replaced (the dev server moved ports, or the file was renamed). */
export function setReviewSrc(body: string, src: string): string {
  const next = checkReviewSrc(src);
  if (readReviewSrc(body) === null) throw new ReviewSrcError("review: the document has no artifact iframe to update");
  const escaped = escAttr(next);
  return body
    .replace(SRC_RE, () => `${REVIEW_SRC_ATTR}="${escaped}"`)
    .replace(/(<iframe\b[^>]*?\s)src="[^"]*"/, (_match, prefix: string) => `${prefix}src="${escaped}"`);
}

/**
 * The source the review view shows for the document at `path` (its path as the host names it: absolute on the
 * desktop, workspace-relative in a hosted workspace). A sidecar of a web page gives its front matter's http(s)
 * `source`; a sidecar of a file gives the file beside it, by name, relative to the sidecar's folder like any review
 * source (so a moved or hand-edited `source:` can't point the view elsewhere); a review document reads its iframe.
 */
export function readReviewSource(path: string, body: string): string | null {
  if (!isSidecarPath(path)) return readReviewSrc(body);
  const source = readSidecarMeta(body).source;
  if (source && /^https?:\/\//i.test(source)) return source;
  const slashed = path.replace(/\\/g, "/");
  if (/(^|\/)\.ap-plan\/web\/url_[^/]*$/.test(slashed)) return null; // a web sidecar without a usable URL
  const name = slashed.split("/").pop()!.slice(0, -SIDECAR_SUFFIX.length);
  return name || null;
}
