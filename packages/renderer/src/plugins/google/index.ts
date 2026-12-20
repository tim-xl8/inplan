// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The google viewer plugin (contract.ts ViewerPlugin): Google Docs, Sheets and Slides links
// (https://docs.google.com/{document,spreadsheets,presentation}/d/<id>/...) shown through Google's own embeddable
// /preview page. The frame is Google's origin, never inplan's; nothing assumes the member is signed in to Google in
// that frame, so a bar above it always offers "Open in Google".
//
// What can and can't be detected: a cross-origin frame can't be inspected, and browsers fire `load` even for the
// page they show when Google refuses to be framed or asks for a sign-in (and iframes have no `error` event). So a
// refused preview looks loaded, and the always-visible bar is the way out. The only failure seen from here is a
// frame that never loads at all (no `load` within GOOGLE_LOAD_TIMEOUT_MS, e.g. the network is down): then the
// message becomes the whole view.

import type { Disposable, MenuItem, ResourceLocation, TabContext, ViewerPlugin } from "@inplan/core";
import { OPEN_IN_GOOGLE, makeFrame, openInNewWindow, showNotice, watchZoom } from "../shared";

export type GoogleKind = "document" | "spreadsheets" | "presentation";

export interface GoogleDoc {
  kind: GoogleKind;
  id: string;
  /** Google's embeddable read-only view of the document. */
  previewUrl: string;
  /** The document in Google's own app (the link as given, normalised). */
  openUrl: string;
}

/** Above any generic web plugin (a host's "*" browser plugin), below nothing that targets docs.google.com itself. */
export const GOOGLE_SCORE = 150;
/** If the frame hasn't fired `load` by then it never loaded (not the same as Google refusing it: see the header). */
export const GOOGLE_LOAD_TIMEOUT_MS = 20_000;

const LABEL: Record<GoogleKind, { doc: string; app: string }> = {
  document: { doc: "Google Doc", app: "Google Docs" },
  spreadsheets: { doc: "Google Sheet", app: "Google Sheets" },
  presentation: { doc: "Google Slides", app: "Google Slides" },
};

/** Parse a Google Docs/Sheets/Slides link; null for anything else. Accepts /u/<n>/ account prefixes. */
export function parseGoogleUrl(raw: string): GoogleDoc | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.hostname !== "docs.google.com" || u.port) return null;
  const m = /^\/(document|spreadsheets|presentation)(?:\/u\/\d+)?\/d\/([A-Za-z0-9_-]{10,})(?:\/|$)/.exec(u.pathname);
  if (!m) return null;
  const kind = m[1] as GoogleKind;
  const id = m[2]!;
  const base = `https://docs.google.com/${kind}/d/${id}`;
  const keep = new URLSearchParams();
  const resourceKey = u.searchParams.get("resourcekey");
  if (resourceKey) keep.set("resourcekey", resourceKey);
  if (kind === "spreadsheets") {
    // A sheet link names its tab as #gid=N (or ?gid=N); the preview takes it as a query parameter.
    const gid = u.searchParams.get("gid") ?? /(?:^|[#&])gid=(\d+)/.exec(u.hash)?.[1] ?? null;
    if (gid && /^\d+$/.test(gid)) keep.set("gid", gid);
  }
  const q = keep.toString();
  return { kind, id, previewUrl: `${base}/preview${q ? `?${q}` : ""}`, openUrl: u.toString() };
}

function docOf(location: ResourceLocation): GoogleDoc | null {
  return location.kind === "url" ? parseGoogleUrl(location.url) : null;
}

const ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" fill="#4285f4"/>' +
  '<path d="M14 2v6h6" fill="#a1c2fa"/><path d="M8 12h8M8 15h8M8 18h5" stroke="#fff" stroke-width="1.5"/></svg>';

/** The tab still carries a placeholder title (empty, or the link itself), not one a page or the member set. */
function placeholderTitle(title: string, url: string): boolean {
  const t = title.trim();
  return !t || t === url || /^(https?:\/\/)?docs\.google\.com\//i.test(t);
}

function link(text: string, href: string): HTMLAnchorElement {
  const a = document.createElement("a");
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.textContent = text;
  return a;
}

function render(host: HTMLElement, ctx: TabContext): Disposable {
  const loc = ctx.tab.location;
  const doc = docOf(loc);
  if (!doc || loc.kind !== "url") {
    showNotice(host, "This isn't a Google Docs, Sheets or Slides link.", "error");
    return { dispose: () => host.replaceChildren() };
  }
  const label = LABEL[doc.kind];
  if (placeholderTitle(ctx.tab.title, loc.url)) ctx.setTitle(label.doc);

  const wrap = document.createElement("div");
  wrap.className = "ap-ws-google";
  wrap.style.cssText = "display:flex;flex-direction:column;width:100%;height:100%;";
  const bar = document.createElement("div");
  bar.className = "ap-ws-notice";
  bar.append(`Not showing? Google may need you to sign in, or the owner may not allow previews. `, link(`Open in ${label.app}`, doc.openUrl));
  const box = document.createElement("div");
  box.style.cssText = "flex:1;min-height:0;overflow:hidden;";
  const frame = makeFrame(ctx.tab.title || label.doc);
  // Google's page in its own origin: its scripts run there (allow-same-origin keeps Google's origin, not ours);
  // its links may open new windows that escape the sandbox, but it can't navigate the shell.
  frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-forms");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.setAttribute("allow", "clipboard-write; fullscreen");
  frame.src = doc.previewUrl;
  box.append(frame);
  wrap.append(bar, box);
  host.replaceChildren(wrap);

  let done = false;
  const neverLoaded = () => {
    if (done) return;
    done = true;
    const notice = showNotice(host, `This ${label.doc} didn't load here. `, "error");
    notice.append(link(`Open in ${label.app}`, doc.openUrl));
  };
  const timer = setTimeout(neverLoaded, GOOGLE_LOAD_TIMEOUT_MS);
  frame.addEventListener("load", () => {
    done = true;
    clearTimeout(timer);
  });
  const stopZoom = watchZoom(ctx, (zoom) => {
    if (zoom === 1) {
      frame.style.transform = "";
      frame.style.width = frame.style.height = "100%";
      return;
    }
    frame.style.transformOrigin = "0 0";
    frame.style.transform = `scale(${zoom})`;
    frame.style.width = frame.style.height = `${100 / zoom}%`;
  });
  return {
    dispose() {
      done = true;
      clearTimeout(timer);
      stopZoom();
      host.replaceChildren();
    },
  };
}

export const googlePlugin: ViewerPlugin = {
  id: "google",
  match: (location) => (docOf(location) ? GOOGLE_SCORE : 0),
  icon: () => ICON,
  render,
  menu(ctx): MenuItem[] {
    const doc = docOf(ctx.tab.location);
    return doc ? [{ id: OPEN_IN_GOOGLE, label: `Open in ${LABEL[doc.kind].app}` }] : [];
  },
  async onMenu(itemId, ctx) {
    const doc = docOf(ctx.tab.location);
    if (itemId !== OPEN_IN_GOOGLE || !doc) return;
    await openInNewWindow(doc.openUrl);
  },
};
