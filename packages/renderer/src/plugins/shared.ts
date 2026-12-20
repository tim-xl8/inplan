// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Small helpers the office and google viewer plugins share. They follow the workspace shell's conventions (the
// `ap-ws-notice` / `ap-ws-frame` classes its stylesheet styles) without importing the shell.

import type { Disposable, ResourceLocation, TabContext } from "@inplan/core";

/** Lower-case extension of a file location's path ("" for anything else). */
export function fileExtension(location: ResourceLocation): string {
  if (location.kind !== "file") return "";
  const name = location.path.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** A one-line notice in the tab's body ("Loading…", or an error the member can act on). */
export function showNotice(host: HTMLElement, text: string, tone?: "error"): HTMLElement {
  const el = document.createElement("div");
  el.className = tone === "error" ? "ap-ws-notice ap-ws-notice--error" : "ap-ws-notice";
  el.textContent = text;
  if (tone === "error") el.setAttribute("role", "alert");
  else el.setAttribute("role", "status");
  host.replaceChildren(el);
  return el;
}

/** An iframe filling the tab. */
export function makeFrame(title: string): HTMLIFrameElement {
  const f = document.createElement("iframe");
  f.className = "ap-ws-frame";
  f.title = title;
  f.style.border = "0";
  f.style.display = "block";
  f.style.width = "100%";
  f.style.height = "100%";
  return f;
}

/** Follow the toolbar zoom. The shell's TabContext may offer `onChange` (zoom and tab are live getters); without
 *  it the zoom is read once at render. Returns a disposer. */
export function watchZoom(ctx: TabContext, apply: (zoom: number) => void): () => void {
  let last = ctx.zoom;
  apply(last);
  const onChange = (ctx as TabContext & { onChange?: (listener: () => void) => Disposable }).onChange;
  if (typeof onChange !== "function") return () => {};
  const sub = onChange.call(ctx, () => {
    if (ctx.zoom !== last) {
      last = ctx.zoom;
      apply(last);
    }
  });
  return () => sub.dispose();
}

/**
 * Open a URL in a new window from a menu action. The URL usually arrives after an await (the host's answer), when
 * the click's user activation may have lapsed, so a blank window is opened synchronously first and pointed at the
 * URL once it is known. `pending` yields the URL; a failure closes the blank window and rethrows.
 */
export async function openInNewWindow(pending: Promise<string> | string): Promise<void> {
  const early = typeof pending === "string" ? null : window.open("about:blank", "_blank");
  if (early) {
    try {
      early.opener = null;
    } catch {
      /* some embedders return a proxy that refuses this */
    }
  }
  let url: string;
  try {
    url = safeHttpUrl(await pending);
  } catch (err) {
    early?.close();
    throw err;
  }
  if (early) early.location.href = url;
  else window.open(url, "_blank", "noopener,noreferrer");
}

/** The URL if it is absolute http(s); throws otherwise (never open javascript:, data: or relative URLs). */
export function safeHttpUrl(value: unknown): string {
  if (typeof value !== "string") throw new Error("No link to open.");
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new Error("No link to open.");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("No link to open.");
  return u.toString();
}
