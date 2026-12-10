// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Loopback proxy for review documents: shows a web page or a local file inside the editor with a
// picker injected, so the editor can comment on elements of pages it cannot reach into directly.

import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startFileReviewProxy } from "./files";
import { startReviewProxy } from "./remote";
import type { ProxyOptions, ReviewProxy } from "./server";

export { startReviewProxy, parseTarget, rewriteSetCookie, upstreamHeaders, type RemoteOptions } from "./remote";
export { startFileReviewProxy, resolveInside, type FileOptions } from "./files";
export { errorPage, injectPicker, pickerScript, relaxCsp, PICKER_PATH } from "./inject";
export { checkHostOrigin, type ProxyOptions, type ReviewProxy } from "./server";

export interface ReviewSource extends ReviewProxy {
  /** What the review document's source is shown as without comments (the "open without comments" fallback). */
  fallbackUrl: string;
}

/**
 * Start the right proxy for a review document's `src`: an http(s) URL gets the web proxy; anything
 * else is a file, a `file://` URL or a path (relative to `baseDir`, the review document's folder).
 */
export async function startReviewSource(src: string, opts: ProxyOptions & { baseDir: string }): Promise<ReviewSource> {
  if (/^https?:\/\//i.test(src)) return { ...(await startReviewProxy({ ...opts, target: src })), fallbackUrl: src };
  const file = /^file:\/\//i.test(src) ? fileURLToPath(src) : resolve(opts.baseDir, src);
  return { ...(await startFileReviewProxy({ ...opts, file })), fallbackUrl: pathToFileURL(file).href };
}
