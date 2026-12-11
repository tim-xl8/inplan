// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `inplan review <file>.review.html --src <url|path> [--title T]` creates (or re-points) a review
// document: an HTML wrapper around an artifact, plus the usual comment data block. A pure text
// transform like commentAdd, so it is unit-testable; cli.ts only reads and writes the file.

import { checkIntegrity, createReviewBody, isReviewPath, parse, readReviewSrc, serialize, setReviewSrc, ReviewSrcError } from "@inplan/core";

export class ReviewDocError extends Error {}

export interface ReviewDocInput {
  src: string;
  title?: string;
}

/** The text of the review document for `existing` (null/undefined when the file is new). An existing
 *  document keeps its comments and only changes its source, so the agent can re-point it when a dev
 *  server restarts on another port without losing the thread. */
export function buildReviewDoc(file: string, existing: string | null | undefined, input: ReviewDocInput): { text: string; created: boolean } {
  if (!isReviewPath(file)) throw new ReviewDocError(`review: the file name must end in .review.html: ${file}`);
  try {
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
