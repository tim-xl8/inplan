// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `inplan review <file>.review.html --src <url|path> [--title T]` creates (or re-points) a review
// document: an HTML wrapper around an artifact, plus the usual comment data block. A pure text
// transform like commentAdd, so it is unit-testable; cli.ts only reads and writes the file.
//
// `inplan review [<root>/.ap-plan/web/url_<host>_<hash>.inplan.md] --src <url>` does the same for a web page's
// sidecar (core's workspace/sidecar.ts): front matter naming the page, then the comment block. With no file, cli.ts
// names the sidecar from the URL (sidecarDoc.ts, defaultReviewFile).

import {
  checkIntegrity,
  checkReviewSrc,
  createReviewBody,
  createSidecar,
  isReviewPath,
  isSidecarPath,
  parse,
  readReviewSrc,
  readSidecarMeta,
  serialize,
  setReviewSrc,
  setSidecarSource,
  sidecarUrl,
  ReviewSrcError,
  SidecarPathError,
  type Opener,
} from "@inplan/core";

export class ReviewDocError extends Error {}

export interface ReviewDocInput {
  src: string;
  title?: string;
  /** A new sidecar's `created` (ISO-8601) and who asked for it; ignored for `.review.html`. */
  created?: string;
  opener?: Opener;
}

const baseName = (file: string): string => file.replace(/\\/g, "/").split("/").pop() ?? file;

/** A web page's sidecar: created with the page's URL, or re-pointed at a new one (keeping its comments). */
function buildSidecarReview(file: string, existing: string | null | undefined, input: ReviewDocInput): { text: string; created: boolean } {
  if (!baseName(file).startsWith("url_")) {
    throw new ReviewDocError(`review: ${file} is a file's comments; its source is the file beside it. Open it with \`inplan open\``);
  }
  const src = checkReviewSrc(input.src);
  if (!/^https?:\/\//i.test(src)) throw new ReviewDocError("review: a web page's sidecar needs an http(s) --src");
  try {
    if (existing === null || existing === undefined || existing.trim() === "") {
      const text = createSidecar({ kind: "url", url: src }, { created: input.created ?? new Date().toISOString(), opener: input.opener ?? "agent" });
      return { text, created: true };
    }
    if (readSidecarMeta(existing).source === null) throw new ReviewDocError(`review: ${file} exists but is not a web page's sidecar (it has no source)`);
    const next = parse(setSidecarSource(existing, sidecarUrl(src)));
    const integrity = checkIntegrity(next);
    if (!integrity.ok) throw new ReviewDocError(`review: the document has a structural problem: ${integrity.errors.map((e) => e.message).join("; ")}`);
    return { text: serialize(next), created: false };
  } catch (err) {
    if (err instanceof SidecarPathError) throw new ReviewDocError(`review: ${err.message}`);
    throw err;
  }
}

/** The text of the review document for `existing` (null/undefined when the file is new). An existing
 *  document keeps its comments and only changes its source, so the agent can re-point it when a dev
 *  server restarts on another port without losing the thread. */
export function buildReviewDoc(file: string, existing: string | null | undefined, input: ReviewDocInput): { text: string; created: boolean } {
  if (!isReviewPath(file)) throw new ReviewDocError(`review: the file name must end in .review.html or .inplan.md: ${file}`);
  try {
    if (isSidecarPath(file)) return buildSidecarReview(file, existing, input);
    if (existing === null || existing === undefined || existing.trim() === "") {
      return { text: serialize({ body: createReviewBody(input), comments: [] }), created: true };
    }
    const doc = parse(existing);
    if (readReviewSrc(doc.body) === null) throw new ReviewDocError(`review: ${file} exists but is not a review document`);
    const next = { ...doc, body: setReviewSrc(doc.body, input.src) };
    const integrity = checkIntegrity(next);
    if (!integrity.ok) throw new ReviewDocError(`review: the document has a structural problem: ${integrity.errors.map((e) => e.message).join("; ")}`);
    return { text: serialize(next), created: false };
  } catch (err) {
    if (err instanceof ReviewSrcError) throw new ReviewDocError(err.message);
    throw err;
  }
}
