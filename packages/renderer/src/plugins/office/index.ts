// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The office viewer plugin (contract.ts ViewerPlugin): Word, PowerPoint and spreadsheet files from the workspace,
// drawn the way the apps show them (Word pages, slides, one tab per sheet) by the pinned renderers AgentPool uses.
// The file's bytes come from the host (`file.read` -> a URL, fetched here) and are handed to a sandboxed,
// opaque-origin frame that does all parsing and drawing (frame.ts), so nothing in the file runs with the shell's
// origin. Office tabs are read-only views: no Access modes. The tab menu offers a Google Docs/Sheets/Slides copy
// through the host (`google.open`).

import type { Disposable, MenuItem, ResourceLocation, TabContext, ViewerPlugin } from "@inplan/core";
import { OPEN_IN_GOOGLE, fileExtension, makeFrame, openInNewWindow, showNotice, watchZoom } from "../shared";
import { FRAME_SANDBOX, MSG, frameDocument, makeNonce } from "./frame";
import { rendererScripts, type OfficeKind } from "./sources";

export type { OfficeKind } from "./sources";

const KINDS: Record<string, OfficeKind> = {
  docx: "docx",
  docm: "docx",
  pptx: "pptx",
  pptm: "pptx",
  xlsx: "xlsx",
  xlsm: "xlsx",
  xls: "xlsx",
  ods: "xlsx",
};

export const OFFICE_SCORE = 50;
export const OFFICE_FAILED = "Couldn't show this file. Download it to open it.";
/** How long the frame may take to draw before the tab gives up and says so. */
export const OFFICE_RENDER_TIMEOUT_MS = 60_000;

export function officeKind(location: ResourceLocation): OfficeKind | null {
  return KINDS[fileExtension(location)] ?? null;
}

const GOOGLE_APP: Record<OfficeKind, string> = { docx: "Google Docs", pptx: "Google Slides", xlsx: "Google Sheets" };

const svg = (color: string, letter: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="3" y="2" width="18" height="20" rx="2" fill="${color}"/>` +
  `<text x="12" y="16.5" font-family="Arial,sans-serif" font-size="11" font-weight="700" fill="#fff" text-anchor="middle">${letter}</text></svg>`;
const ICONS: Record<OfficeKind, string> = { docx: svg("#2b579a", "W"), pptx: svg("#c43e1c", "P"), xlsx: svg("#217346", "X") };

/** Zip-based formats start with "PK"; legacy .xls is an OLE compound file (D0 CF 11 E0). */
export function looksLike(kind: OfficeKind, bytes: Uint8Array, ext: string): boolean {
  if (bytes.length < 4) return false;
  const zip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (kind === "xlsx" && ext === "xls") return zip || (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0);
  return zip;
}

async function readBytes(ctx: TabContext, path: string): Promise<ArrayBuffer> {
  const answer = await ctx.host<{ url?: unknown }>({ op: "file.read", path });
  if (!answer || typeof answer.url !== "string" || !answer.url) throw new Error("no url");
  const res = await fetch(answer.url);
  if (!res.ok) throw new Error(`read failed (${res.status})`);
  return res.arrayBuffer();
}

function render(host: HTMLElement, ctx: TabContext): Disposable {
  const loc = ctx.tab.location;
  const kind = officeKind(loc);
  let alive = true;
  const cleanups: (() => void)[] = [];
  const fail = () => {
    if (!alive) return;
    cleanups.splice(0).forEach((c) => c());
    showNotice(host, OFFICE_FAILED, "error");
  };
  showNotice(host, "Loading…");
  void (async () => {
    if (!kind || loc.kind !== "file") throw new Error("not an office file");
    const [bytes, scripts] = await Promise.all([readBytes(ctx, loc.path), rendererScripts(kind)]);
    if (!alive) return;
    if (!looksLike(kind, new Uint8Array(bytes), fileExtension(loc))) throw new Error("not an office file");

    const frame = makeFrame(ctx.tab.title);
    frame.setAttribute("sandbox", FRAME_SANDBOX);
    frame.setAttribute("referrerpolicy", "no-referrer");
    frame.setAttribute("allow", "");
    let sent = false;
    let zoom = ctx.zoom;
    const timer = setTimeout(fail, OFFICE_RENDER_TIMEOUT_MS);
    cleanups.push(() => clearTimeout(timer));
    const onMessage = (event: MessageEvent) => {
      if (!frame.contentWindow || event.source !== frame.contentWindow) return;
      const type = (event.data as { type?: unknown } | null)?.type;
      if (type === MSG.ready && !sent) {
        sent = true;
        frame.contentWindow.postMessage({ type: MSG.file, kind, bytes, zoom }, "*", [bytes]);
      } else if (type === MSG.rendered) {
        clearTimeout(timer);
      } else if (type === MSG.error) {
        fail();
      }
    };
    window.addEventListener("message", onMessage);
    cleanups.push(() => window.removeEventListener("message", onMessage));
    cleanups.push(
      watchZoom(ctx, (z) => {
        zoom = z;
        if (sent) frame.contentWindow?.postMessage({ type: MSG.zoom, zoom: z }, "*");
      }),
    );
    frame.srcdoc = frameDocument(kind, scripts, makeNonce());
    host.replaceChildren(frame);
  })().catch((error) => {
    console.warn("inplan office plugin:", error);
    fail();
  });
  return {
    dispose() {
      alive = false;
      cleanups.splice(0).forEach((c) => c());
      host.replaceChildren();
    },
  };
}

export const officePlugin: ViewerPlugin = {
  id: "office",
  match: (location) => (officeKind(location) ? OFFICE_SCORE : 0),
  icon: (location) => ICONS[officeKind(location) ?? "docx"],
  render,
  menu(ctx): MenuItem[] {
    const kind = officeKind(ctx.tab.location);
    return kind ? [{ id: OPEN_IN_GOOGLE, label: `Open in ${GOOGLE_APP[kind]}` }] : [];
  },
  async onMenu(itemId, ctx) {
    const loc = ctx.tab.location;
    if (itemId !== OPEN_IN_GOOGLE || loc.kind !== "file" || !officeKind(loc)) return;
    await openInNewWindow(ctx.host<{ url?: unknown }>({ op: "google.open", path: loc.path }).then((a) => a?.url as string));
  },
};
