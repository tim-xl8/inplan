// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The workspace's built-in viewer plugins (contract.ts ViewerPlugin): markdown (plan.md in the full editor, other
// Markdown read-only), image, html (a sandboxed frame) and pdf. Each reads its file through the host
// (`file.read` -> a URL), so nothing here touches the file system. The Office and Google plugins are built
// separately against the same interface and join through WorkspaceShell's `builtins` prop:
//   <WorkspaceShell builtins={[...defaultBuiltins, officePlugin, googlePlugin]} ... />

import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { extensionOf, type Disposable, type HostPluginDescriptor, type ResourceLocation, type TabContext, type ViewerPlugin, descriptorMatches } from "@inplan/core";
import { realHostApi, type I18nState } from "../api";
import { translate } from "../i18n";
import { renderMarkdown } from "../markdown";

// ---------- translation (plugins draw with the DOM, so they can't call the useT hook) ----------

type Translate = (key: string, vars?: Record<string, string | number>) => string;
const ENGLISH: I18nState = { locale: "en", catalogs: {}, available: [], setLocale: () => {} };
let tr: Translate = (key, vars) => translate(ENGLISH, key, vars);
/** The shell hands its `useT` translator to the plugins, so their strings follow the active language. */
export function setPluginTranslator(t: Translate | null): void {
  tr = t ?? ((key, vars) => translate(ENGLISH, key, vars));
}

// ---------- icons (SVG strings; the tab shows them through <img>, so they never run as markup) ----------

// The tab shows these through <img>, where CSS variables and currentColor don't reach, so the stroke is a literal:
// the editor's own `--muted` (styles.css) as a fixed value. (An icon a plugin supplies chooses its own colors.)
const ICON_STROKE = "#6f6857";
const svg = (body: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="${ICON_STROKE}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;

export const ICONS = {
  plan: svg('<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>'),
  doc: svg('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="14 3 14 9 20 9"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/>'),
  image: svg('<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/>'),
  html: svg('<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>'),
  pdf: svg('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="14 3 14 9 20 9"/><path d="M9 15h6"/>'),
  web: svg('<circle cx="12" cy="12" r="9"/><line x1="3" y1="12" x2="21" y2="12"/><path d="M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18z"/>'),
  new: svg('<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>'),
};

/** A tab icon as an <img> src: URLs (favicons) pass through, SVG strings become data URLs. */
export function iconSrc(icon: string | undefined): string | null {
  if (!icon) return null;
  if (/^\s*<svg[\s>]/i.test(icon)) return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(icon)}`;
  if (/^(https?:|data:image\/)/i.test(icon)) return icon;
  return null;
}

// ---------- helpers ----------

/** A small "loading / failed" line in the tab's body. An error may offer a Retry; loading shows a spinner. */
function notice(host: HTMLElement, text: string, tone?: "error" | "loading", retry?: () => void): HTMLElement {
  const el = document.createElement("div");
  el.className = tone === "error" ? "ap-ws-notice ap-ws-notice--error" : "ap-ws-notice";
  if (tone === "loading") {
    const spin = document.createElement("span");
    spin.className = "ap-spinner-sm";
    spin.setAttribute("aria-hidden", "true");
    el.append(spin, " ");
  }
  el.append(text);
  el.setAttribute("role", tone === "error" ? "alert" : "status");
  if (tone === "error" && retry) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ap-ws-notice-retry";
    button.textContent = tr("ws.retry");
    button.addEventListener("click", retry);
    el.append(" ", button);
  }
  host.replaceChildren(el);
  return el;
}

async function readUrl(ctx: TabContext): Promise<string> {
  const loc = ctx.tab.location;
  const path = loc.kind === "plan" ? "plan.md" : loc.kind === "file" ? loc.path : null;
  if (!path) throw new Error(tr("ws.err.noFile"));
  const answer = await ctx.host<{ url?: unknown }>({ op: "file.read", path });
  if (!answer || typeof answer.url !== "string" || !answer.url) throw new Error(tr("ws.err.cantOpenFile"));
  return answer.url;
}

/** Run an async render; drops the result once disposed. A failure says why and offers Retry (which runs it again). */
function asyncRender(host: HTMLElement, ctx: TabContext, run: (alive: () => boolean) => Promise<(() => void) | void>): Disposable {
  let alive = true;
  let cleanup: (() => void) | void;
  const start = () => {
    cleanup?.();
    cleanup = undefined;
    notice(host, tr("ws.loading"), "loading");
    run(() => alive)
      .then((c) => {
        if (alive) cleanup = c;
        else c?.();
      })
      .catch((err: unknown) => {
        if (!alive) return;
        const reason = err instanceof Error ? err.message : "";
        notice(host, tr("ws.err.couldntShow", { title: ctx.tab.title, reason }).replace(/\s+/g, " ").trim(), "error", start);
      });
  };
  start();
  return {
    dispose() {
      alive = false;
      cleanup?.();
      host.replaceChildren();
    },
  };
}

function frame(host: HTMLElement, src: string, title: string, sandbox?: string): HTMLIFrameElement {
  const f = document.createElement("iframe");
  f.className = "ap-ws-frame";
  f.title = title;
  if (sandbox !== undefined) f.setAttribute("sandbox", sandbox);
  f.src = src;
  host.replaceChildren(f);
  return f;
}

/** Scale a frame or element by the toolbar zoom, keeping it filling the tab. */
function applyZoom(el: HTMLElement, zoom: number): void {
  if (zoom === 1) {
    el.style.transform = "";
    el.style.width = "";
    el.style.height = "";
    return;
  }
  el.style.transformOrigin = "0 0";
  el.style.transform = `scale(${zoom})`;
  el.style.width = `${100 / zoom}%`;
  el.style.height = `${100 / zoom}%`;
}

// ---------- markdown ----------

const MD_EXT = new Set(["md", "markdown", "mdown", "mkd"]);

function stripFrontMatter(text: string): string {
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
}

/** plan.md opens in the full editor (the same AppRoot the web edition mounts, over the host's installed api);
 *  any other Markdown file renders read-only. */
export const markdownPlugin: ViewerPlugin = {
  id: "markdown",
  match: (loc) => (loc.kind === "plan" ? 100 : MD_EXT.has(extensionOf(loc)) ? 60 : 0),
  icon: (loc) => (loc.kind === "plan" ? ICONS.plan : ICONS.doc),
  render(host, ctx) {
    if (ctx.tab.location.kind === "plan") return renderPlanEditor(host);
    return asyncRender(host, ctx, async (alive) => {
      const url = await readUrl(ctx);
      const res = await fetch(url);
      if (!res.ok) throw new Error(tr("ws.err.cantReadFile", { status: res.status }));
      const text = await res.text();
      if (!alive()) return;
      const wrap = document.createElement("div");
      wrap.className = "ap-ws-markdown";
      const body = document.createElement("div");
      body.className = "ap-rendered";
      const path = ctx.tab.location.kind === "file" ? ctx.tab.location.path : undefined;
      body.innerHTML = renderMarkdown(stripFrontMatter(text), undefined, path); // markdown-it escapes raw HTML (markdown.ts)
      wrap.append(body);
      host.replaceChildren(wrap);
      const zoom = () => {
        wrap.style.fontSize = ctx.zoom === 1 ? "" : `${ctx.zoom * 100}%`;
      };
      zoom();
      const sub = ctx.onChange(zoom);
      return () => sub.dispose();
    });
  },
};

function renderPlanEditor(host: HTMLElement): Disposable {
  let hasApi = false;
  try {
    hasApi = !!realHostApi();
  } catch {
    hasApi = false;
  }
  if (!hasApi) {
    notice(host, tr("ws.err.planUnavailable"), "error");
    return { dispose: () => host.replaceChildren() };
  }
  let root: Root | null = null;
  let disposed = false;
  const mount = document.createElement("div");
  mount.className = "ap-ws-plan";
  host.replaceChildren(mount);
  // Loaded on demand so the shell (and its tests) don't pull the whole editor until a plan tab opens.
  void import("../App").then(({ AppRoot }) => {
    if (disposed) return;
    root = createRoot(mount);
    root.render(createElement(AppRoot));
  });
  return {
    dispose() {
      disposed = true;
      const r = root;
      root = null;
      // Unmount after the current render pass: React refuses a synchronous unmount from inside a render.
      if (r) queueMicrotask(() => r.unmount());
      host.replaceChildren();
    },
  };
}

// ---------- image ----------

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "bmp", "ico"]);

export const imagePlugin: ViewerPlugin = {
  id: "image",
  match: (loc) => (IMAGE_EXT.has(extensionOf(loc)) ? 50 : 0),
  icon: () => ICONS.image,
  render(host, ctx) {
    return asyncRender(host, ctx, async (alive) => {
      const url = await readUrl(ctx);
      if (!alive()) return;
      const wrap = document.createElement("div");
      wrap.className = "ap-ws-image";
      const img = document.createElement("img");
      img.alt = ctx.tab.title;
      img.src = url;
      wrap.append(img);
      host.replaceChildren(wrap);
      const zoom = () => {
        // 100% fits the tab (never upscaled past the image's own size); other zooms scale from there.
        img.style.maxWidth = ctx.zoom === 1 ? "100%" : "none";
        img.style.width = ctx.zoom === 1 ? "" : `${ctx.zoom * 100}%`;
      };
      zoom();
      const sub = ctx.onChange(zoom);
      return () => sub.dispose();
    });
  },
};

// ---------- html / pdf (frames) ----------

const HTML_EXT = new Set(["html", "htm"]);

/** An HTML file in a sandboxed frame: its scripts run in an opaque origin, never with the workspace's. */
export const htmlPlugin: ViewerPlugin = {
  id: "html",
  match: (loc) => (HTML_EXT.has(extensionOf(loc)) ? 50 : 0),
  icon: () => ICONS.html,
  render(host, ctx) {
    return asyncRender(host, ctx, async (alive) => {
      const url = await readUrl(ctx);
      if (!alive()) return;
      const f = frame(host, url, ctx.tab.title, "allow-scripts allow-popups allow-popups-to-escape-sandbox");
      const zoom = () => applyZoom(f, ctx.zoom);
      zoom();
      const sub = ctx.onChange(zoom);
      return () => sub.dispose();
    });
  },
};

export const pdfPlugin: ViewerPlugin = {
  id: "pdf",
  match: (loc) => (extensionOf(loc) === "pdf" ? 50 : 0),
  icon: () => ICONS.pdf,
  render(host, ctx) {
    return asyncRender(host, ctx, async (alive) => {
      const url = await readUrl(ctx);
      if (!alive()) return;
      frame(host, url, ctx.tab.title); // the browser's own PDF viewer brings its zoom and find
      return undefined;
    });
  },
};

/** The plugins the shell ships with. Office and Google join later through the `builtins` prop. */
export const defaultBuiltins: readonly ViewerPlugin[] = [markdownPlugin, imagePlugin, htmlPlugin, pdfPlugin];

// ---------- host plugins (descriptors from inplan:register-plugin) ----------

/** Turn a host's descriptor into a ViewerPlugin: its view is a frame whose URL the host supplies (`browser.view`),
 *  and its menu items go back to the host (`plugin.menu`). No host code runs in inplan's origin. */
export function hostPlugin(desc: HostPluginDescriptor): ViewerPlugin {
  return {
    id: desc.id,
    match: (loc: ResourceLocation) => (descriptorMatches(desc, loc) ? desc.score : 0),
    icon: () => desc.icon ?? ICONS.web,
    ...(desc.access ? { access: desc.access } : {}),
    menu: () => [...(desc.menu ?? [])],
    onMenu: (itemId, ctx) => ctx.host({ op: "plugin.menu", pluginId: desc.id, itemId, tabId: ctx.tab.id }).then(() => undefined),
    render(host, ctx) {
      const loc = ctx.tab.location;
      if (loc.kind !== "url") {
        notice(host, tr("ws.err.webOnly", { label: desc.label }), "error");
        return { dispose: () => host.replaceChildren() };
      }
      return asyncRender(host, ctx, async (alive) => {
        const view = await ctx.host<{ url?: string | null; notice?: string }>({ op: "browser.view", url: loc.url });
        if (!alive()) return;
        if (!view || typeof view.url !== "string" || !view.url) {
          notice(host, view?.notice || tr("ws.err.cantShowNow", { label: desc.label }));
          return;
        }
        const f = frame(host, view.url, ctx.tab.title);
        f.setAttribute("allow", "clipboard-read; clipboard-write; fullscreen");
        if (view.notice) {
          const bar = document.createElement("div");
          bar.className = "ap-ws-notice";
          bar.textContent = view.notice;
          host.prepend(bar);
        }
        return undefined;
      });
    },
  };
}
