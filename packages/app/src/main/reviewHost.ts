// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Review documents on the desktop: one loopback proxy per review document (a web page with a picker
// injected, or a local file served the same way), started when the editor asks where to show the
// page and stopped when the document is left or the window closes. The proxy itself lives in
// @inplan/review-proxy; this is only the lifecycle and the answer the renderer gets (Api.reviewPage).

import { dirname } from "node:path";
import { isReviewPath } from "@inplan/core/node";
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

interface ReviewEntry {
  startup: Promise<ReviewSource | null>;
  closing?: Promise<void>;
  running?: boolean;
}

export function createReviewHost(start: StartReviewSource, log: (msg: string) => void = () => {}) {
  // Keep starting and closing entries too: a replacement must wait for the previous proxy to
  // finish shutting down, and a close must invalidate an in-flight answer immediately.
  const entries = new Map<string, ReviewEntry>();

  const close = async (docPath: string): Promise<void> => {
    const entry = entries.get(docPath);
    if (!entry) return;
    await (entry.closing ??= entry.startup.then(async (proxy) => {
      try {
        await proxy?.close();
      } catch (e) {
        log(`review: could not stop the proxy for ${docPath}: ${String(e)}`);
      }
    }).finally(() => {
      if (entries.get(docPath) === entry) entries.delete(docPath);
    }));
  };

  return {
    /**
     * Where to show `src` for the review document at `docPath`. Replaces the document's earlier proxy
     * (the source may have been re-pointed). Without a proxy (no usable window origin, or it failed to
     * start) an http(s) source is framed as is, view only; anything else cannot be shown.
     * A superseded or closed request returns null instead of an obsolete answer.
     */
    async page(src: string, docPath: string, windowUrl: string): Promise<ReviewPageAnswer | null> {
      const stopped = close(docPath);
      const entry: ReviewEntry = {
        startup: stopped.then(async () => {
          if (entry.closing) return null;
          const hostOrigin = hostOriginOf(windowUrl);
          if (!hostOrigin) {
            log(`review: window origin ${JSON.stringify(windowUrl)} cannot host a review proxy; showing the page without comments`);
            return null;
          }
          try {
            // The editor (localhost) and the proxy (127.0.0.1) are different sites.
            return await start(src, { hostOrigin, baseDir: dirname(docPath), sameSite: "None" });
          } catch (e) {
            if (!entry.closing) log(`review: could not start the proxy for ${src}: ${String(e)}`);
            return null;
          }
        }),
      };
      entries.set(docPath, entry);

      const proxy = await entry.startup;
      if (entry.closing) return null;
      if (!proxy) {
        entries.delete(docPath);
        return /^https?:\/\//i.test(src) ? { url: src } : null;
      }
      entry.running = true;
      return { url: proxy.url, viewerOrigin: proxy.origin, fallbackUrl: proxy.fallbackUrl };
    },
    close,
    async closeAll(): Promise<void> {
      await Promise.all([...entries.keys()].map(close));
    },
    get size(): number {
      return [...entries.values()].filter((entry) => entry.running && !entry.closing).length;
    },
  };
}

type ReviewWindow = {
  isDestroyed(): boolean;
  webContents: { isDestroyed(): boolean; mainFrame: unknown; getURL(): string };
};

/** Only the editor's main frame can request a proxy, and only for an open review document. */
export function reviewPageHandler(
  host: Pick<ReturnType<typeof createReviewHost>, "page">,
  session: { paths: { file: string } } | null,
  win: ReviewWindow | null,
  event: { sender: unknown; senderFrame: unknown },
  src: unknown,
): Promise<ReviewPageAnswer | null> | null {
  if (typeof src !== "string" || !src.trim() || !session || !isReviewPath(session.paths.file) || !win || win.isDestroyed()) return null;
  const { webContents } = win;
  if (event.sender !== webContents || webContents.isDestroyed()) return null;
  const frame = event.senderFrame;
  if (!frame || frame !== webContents.mainFrame) return null;
  return host.page(src, session.paths.file, webContents.getURL());
}

/** A replaced or crashed renderer cannot use the old page URL; do not keep its proxy alive. */
export function bindReviewWindowLifecycle(
  host: Pick<ReturnType<typeof createReviewHost>, "closeAll">,
  win: {
    once(event: "closed", listener: () => void): void;
    webContents: {
      on(event: "did-navigate", listener: () => void): void;
      on(event: "render-process-gone", listener: () => void): void;
    };
  },
): void {
  const close = () => { void host.closeAll(); };
  win.webContents.on("did-navigate", close);
  win.webContents.on("render-process-gone", close);
  win.once("closed", close);
}
