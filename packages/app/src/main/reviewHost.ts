// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Review documents on the desktop: one loopback proxy per review document (a web page with a picker
// injected, or a local file served the same way), started when the editor asks where to show the
// page and stopped when the document is left or the window closes. The proxy itself lives in
// @inplan/review-proxy; this is only the lifecycle and the answer the renderer gets (Api.reviewPage).

import { dirname } from "node:path";
import type { ReviewSource } from "@inplan/review-proxy";

export interface ReviewPageAnswer {
  url: string;
  viewerOrigin?: string;
  fallbackUrl?: string;
}

export type StartReviewSource = (src: string, opts: { hostOrigin: string; baseDir: string; sameSite: "None" }) => Promise<ReviewSource>;

/** The origin of the editor window's page, or null when it has none the proxy can address (a page loaded
 *  from disk has an opaque origin, and a frame cannot post a message to it without `*`). */
export function hostOriginOf(windowUrl: string): string | null {
  try {
    const u = new URL(windowUrl);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : null;
  } catch {
    return null;
  }
}

export function createReviewHost(start: StartReviewSource, log: (msg: string) => void = () => {}) {
  const running = new Map<string, ReviewSource>();

  const close = async (docPath: string): Promise<void> => {
    const p = running.get(docPath);
    running.delete(docPath);
    await p?.close();
  };

  return {
    /**
     * Where to show `src` for the review document at `docPath`. Replaces the document's earlier proxy
     * (the source may have been re-pointed). Without a proxy (no usable window origin, or it failed to
     * start) an http(s) source is framed as is, view only; anything else cannot be shown.
     */
    async page(src: string, docPath: string, windowUrl: string): Promise<ReviewPageAnswer | null> {
      await close(docPath);
      const plain: ReviewPageAnswer | null = /^https?:\/\//i.test(src) ? { url: src } : null;
      const hostOrigin = hostOriginOf(windowUrl);
      if (!hostOrigin) {
        log(`review: window origin ${JSON.stringify(windowUrl)} cannot host a review proxy; showing the page without comments`);
        return plain;
      }
      try {
        // The editor (localhost dev server) and the proxy (127.0.0.1) are different sites, so the token cookie must be SameSite=None.
        const p = await start(src, { hostOrigin, baseDir: dirname(docPath), sameSite: "None" });
        running.set(docPath, p);
        return { url: p.url, viewerOrigin: p.origin, fallbackUrl: p.fallbackUrl };
      } catch (e) {
        log(`review: could not start the proxy for ${src}: ${(e as Error).message}`);
        return plain;
      }
    },
    close,
    async closeAll(): Promise<void> {
      await Promise.all([...running.keys()].map(close));
    },
    get size(): number {
      return running.size;
    },
  };
}
