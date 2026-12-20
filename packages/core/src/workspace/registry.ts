// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Pure rules behind the workspace shell (contract.ts): which viewer plugin takes a location, how a host plugin
// descriptor matches URLs, who may change a tab's Access, how wide a tab is, what the new tab's address field means,
// and the title a tab starts with. No DOM and no React, so the renderer and any host can share and test them.

import {
  ACCESS_MODES,
  type Access,
  type HostPluginDescriptor,
  type Opener,
  type ResourceLocation,
  type TabState,
  type ViewerPlugin,
} from "./contract";

// ---------- plugin selection ----------

/** Does a host plugin descriptor take this location? "*" takes any http(s) URL; any other pattern is an origin
 *  ("https://a.com") or an origin-and-path prefix ("https://a.com/app/"). */
export function descriptorMatches(desc: Pick<HostPluginDescriptor, "urls">, location: ResourceLocation): boolean {
  if (location.kind !== "url") return false;
  let url: URL;
  try {
    url = new URL(location.url);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  return desc.urls.some((pattern) => {
    if (pattern === "*") return true;
    let p: URL;
    try {
      p = new URL(pattern);
    } catch {
      return false;
    }
    if (p.origin !== url.origin) return false;
    // An origin-only pattern ("https://a.com" parses with pathname "/") takes the whole origin.
    return p.pathname === "/" || url.pathname.startsWith(p.pathname);
  });
}

/** The plugin with the highest positive score for a location, or null when none takes it. On a tie the plugin
 *  listed later wins, so a host-registered plugin (appended after the builtins) beats a builtin of equal score. */
export function pickPlugin<P extends Pick<ViewerPlugin, "match">>(location: ResourceLocation, plugins: readonly P[]): P | null {
  if (location.kind === "new") return null;
  let best: P | null = null;
  let bestScore = 0;
  for (const plugin of plugins) {
    let score = 0;
    try {
      score = plugin.match(location);
    } catch {
      score = 0; // a plugin that throws can't take the location; it must not break the shell
    }
    if (Number.isFinite(score) && score > 0 && score >= bestScore) {
      best = plugin;
      bestScore = score;
    }
  }
  return best;
}

/** Add or replace (same id) a plugin in a list, keeping the order of the others. */
export function upsertPlugin<T extends { id: string }>(list: readonly T[], plugin: T): T[] {
  const i = list.findIndex((p) => p.id === plugin.id);
  if (i < 0) return [...list, plugin];
  const next = [...list];
  next[i] = plugin;
  return next;
}

/**
 * Is this a HostPluginDescriptor the shell can safely build a plugin from? A host's message is untrusted data until
 * checked: every field the shell reads at render time must have the shape it assumes (a descriptor with `access: 5`
 * or a string `menu` must not reach the render path). `access` entries must be known modes; `menu` entries need an
 * id and a label; `score` must be finite; `icon` must be a string.
 */
export function isHostPluginDescriptor(value: unknown): value is HostPluginDescriptor {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || !v.id || typeof v.label !== "string") return false;
  if (!Array.isArray(v.urls) || !v.urls.every((u) => typeof u === "string")) return false;
  if (typeof v.score !== "number" || !Number.isFinite(v.score)) return false;
  if (v.icon !== undefined && typeof v.icon !== "string") return false;
  if (v.access !== undefined && !(Array.isArray(v.access) && v.access.every((a) => typeof a === "string" && (ACCESS_MODES as readonly string[]).includes(a)))) return false;
  if (v.menu !== undefined) {
    if (!Array.isArray(v.menu)) return false;
    for (const item of v.menu as unknown[]) {
      if (!item || typeof item !== "object") return false;
      const m = item as Record<string, unknown>;
      if (typeof m.id !== "string" || !m.id || typeof m.label !== "string") return false;
      if (m.tone !== undefined && m.tone !== "danger") return false;
      if (m.checked !== undefined && typeof m.checked !== "boolean") return false;
    }
  }
  return true;
}

// ---------- Access ----------

/** The Access modes a plugin offers, in the contract's order; empty when it declares none. */
export function accessModes(plugin: Pick<ViewerPlugin, "access"> | null | undefined): Access[] {
  const declared = plugin?.access;
  if (!Array.isArray(declared) || declared.length === 0) return [];
  return ACCESS_MODES.filter((m) => declared.includes(m));
}

/** May `by` change this tab's Access to `next`? The member may pick any mode the plugin offers. The agent may only
 *  widen its own "agent" tab to "shared"; every other change is the member's. */
export function canSetAccess(tab: Pick<TabState, "access" | "opener">, next: Access, by: Opener, offered: readonly Access[]): boolean {
  if (!offered.includes(next)) return false;
  if (by === "member") return true;
  return tab.opener === "agent" && tab.access === "agent" && next === "shared";
}

// ---------- tab strip ----------

export const TAB_MIN_WIDTH = 72;
export const TAB_MAX_WIDTH = 220;
/** Below this width a tab shows its menu and close buttons only while selected or hovered. */
export const TAB_NARROW_WIDTH = 120;

/** Chrome-style equal tab width: the strip's width shared by the tabs, clamped to [72, 220]. */
export function tabWidth(stripWidth: number, count: number): number {
  if (count <= 0 || !Number.isFinite(stripWidth) || stripWidth <= 0) return TAB_MAX_WIDTH;
  return Math.max(TAB_MIN_WIDTH, Math.min(TAB_MAX_WIDTH, Math.floor(stripWidth / count)));
}

/** Do `count` tabs at their clamped width overflow the strip (so it scrolls sideways)? */
export function tabsOverflow(stripWidth: number, count: number): boolean {
  return count > 0 && tabWidth(stripWidth, count) * count > stripWidth;
}

// ---------- the new tab's address field ----------

/** File extensions the address field treats as a path even when the text looks like a host ("notes.md"). */
const FILE_EXTENSIONS = new Set([
  "md", "markdown", "txt", "json", "yaml", "yml", "toml", "csv", "tsv", "html", "htm", "pdf", "png", "jpg", "jpeg",
  "gif", "webp", "svg", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp", "rtf", "ts", "tsx", "js",
  "jsx", "mjs", "cjs", "py", "rb", "go", "rs", "java", "kt", "swift", "c", "h", "cpp", "hpp", "cs", "sh", "css", "scss",
  "xml", "log", "ini", "cfg", "conf", "lock", "sql", "zip", "gz", "tar", "mp4", "mov", "mp3", "wav",
]);

export type AddressResult = { ok: true; location: ResourceLocation } | { ok: false; error: "empty" | "outside" | "invalid-url" };

/** What the new tab's address field means: "plan.md", an http(s) URL (with or without its scheme), or a workspace
 *  path. Paths are workspace-relative; ".." and other URL schemes are refused. */
export function parseAddress(input: string): AddressResult {
  const text = input.trim();
  if (!text) return { ok: false, error: "empty" };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, error: "invalid-url" };
      return { ok: true, location: { kind: "url", url: url.href } };
    } catch {
      return { ok: false, error: "invalid-url" };
    }
  }
  if (/^localhost(:\d+)?(\/|$)/i.test(text) || /^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/|$)/.test(text)) {
    return toUrl(`http://${text}`);
  }
  const first = text.split("/")[0]!;
  const host = first.replace(/:\d+$/, "");
  const tld = host.includes(".") ? host.slice(host.lastIndexOf(".") + 1) : "";
  const looksLikeHost =
    /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(host) &&
    /^[a-z]{2,24}$/i.test(tld) &&
    (!FILE_EXTENSIONS.has(tld.toLowerCase()) || /^www\./i.test(host));
  if (looksLikeHost && !/\s/.test(text)) return toUrl(`https://${text}`);
  // A scheme without "//" (data:, javascript:, mailto:) is not a path. A drive letter ("C:\\x") is an absolute one.
  // (A file that really has a colon in its first segment is typed with a leading "./".)
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !text.startsWith("./")) {
    return /^[a-z]:[\\/]/i.test(text) ? { ok: false, error: "outside" } : { ok: false, error: "invalid-url" };
  }
  const segments = text.replace(/\\/g, "/").split("/").filter((seg) => seg !== "" && seg !== ".");
  if (segments.length === 0 || segments.includes("..")) return { ok: false, error: "outside" };
  const path = segments.join("/");
  if (!isWorkspacePath(path)) return { ok: false, error: "outside" };
  if (path === "plan.md") return { ok: true, location: { kind: "plan" } };
  return { ok: true, location: { kind: "file", path } };
}

/** Is this a workspace-relative file path as the contract means it: non-empty, no "..", ".", or empty segment, not
 *  absolute (no leading "/", no drive letter), no backslash or control character? Used for paths the host sends. */
export function isWorkspacePath(path: unknown): path is string {
  if (typeof path !== "string" || path.length === 0 || path.length > 4096) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\\\x00-\x1f\x7f]/.test(path)) return false;
  if (path.startsWith("/") || /^[a-zA-Z]:/.test(path)) return false;
  return path.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

function toUrl(text: string): AddressResult {
  try {
    return { ok: true, location: { kind: "url", url: new URL(text).href } };
  } catch {
    return { ok: false, error: "invalid-url" };
  }
}

/** The text the address field shows for a location ("" for a new tab). */
export function addressOf(location: ResourceLocation): string {
  switch (location.kind) {
    case "plan":
      return "plan.md";
    case "file":
      return location.path;
    case "url":
      return location.url;
    case "new":
      return "";
  }
}

/** Two locations point at the same resource. Two new tabs are never the same tab. */
export function sameLocation(a: ResourceLocation, b: ResourceLocation): boolean {
  if (a.kind === "plan" && b.kind === "plan") return true;
  if (a.kind === "file" && b.kind === "file") return a.path === b.path;
  if (a.kind === "url" && b.kind === "url") return a.url === b.url;
  return false;
}

/** The title a tab starts with, before its plugin reports a better one. */
export function initialTitle(location: ResourceLocation): string {
  switch (location.kind) {
    case "plan":
      return "plan.md";
    case "file":
      return location.path.split("/").pop() || location.path;
    case "url":
      try {
        return new URL(location.url).host || location.url;
      } catch {
        return location.url;
      }
    case "new":
      return "New tab";
  }
}

// ---------- popup placement ----------

export interface MenuPlacement {
  left: number;
  top: number;
  /** The most height the menu may take at that spot; it scrolls inside it. */
  maxHeight: number;
}

/**
 * Where a popup menu of `size` goes for its `anchor` (a button's box) in a `viewport`: right edges aligned, kept
 * inside the viewport horizontally, below the anchor when it fits there or when there is more room below than above,
 * else above it. The height it may take is what is available on the chosen side.
 */
export function placeMenu(
  anchor: { top: number; bottom: number; right: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  gap = 4,
  margin = 4,
): MenuPlacement {
  const left = Math.max(margin, Math.min(anchor.right - size.width, viewport.width - size.width - margin));
  const below = Math.max(0, viewport.height - anchor.bottom - gap - margin);
  const above = Math.max(0, anchor.top - gap - margin);
  if (size.height <= below || below >= above) return { left, top: anchor.bottom + gap, maxHeight: below };
  const height = Math.min(size.height, above);
  return { left, top: anchor.top - gap - height, maxHeight: above };
}

/** The lower-cased extension of a file location ("" when none, or not a file). */
export function extensionOf(location: ResourceLocation): string {
  if (location.kind !== "file") return "";
  const name = location.path.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}
