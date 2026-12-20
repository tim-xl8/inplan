// SPDX-License-Identifier: AGPL-3.0-or-later
/// <reference lib="dom" />
// (ViewerPlugin.render takes an HTMLElement; core otherwise compiles without the DOM lib.)
//
// The inplan workspace: the panel that holds every open resource as a tab (plan.md, Markdown, images, web pages,
// Office files, Google documents, the live browser). This file is the contract the pieces are built against:
//   - the workspace shell (renderer: tabs, new tab, tab menu, Access, toolbar),
//   - viewer plugins (built in: markdown, image, html, pdf, office, google; from the host: radiowright),
//   - sidecar files (the .inplan.md beside each resource, packages/core/src/workspace/sidecar.ts),
//   - the host bridge (postMessage between inplan and the page that embeds it, e.g. AgentPool's chat panel).
// Types only: no behaviour lives here, so every piece can be built in parallel against it.

/** Where a tab points. Paths are relative to the workspace root ("docs/report.docx"); URLs are absolute http(s). */
export type ResourceLocation =
  | { kind: "plan" } // the workspace's plan.md
  | { kind: "file"; path: string }
  | { kind: "url"; url: string }
  | { kind: "new" }; // a new tab whose address field is still empty

/**
 * Who may change a tab's resource. Commenting is allowed in every mode.
 *   shared: agent and member both change it
 *   agent:  the agent changes it; the member comments ("Agent only")
 *   user:   the member changes it; the agent reads ("User only")
 *   review: the member comments; the agent reads and can't change it
 * Defaults: a tab the member opens starts "shared"; a tab the agent opens starts "agent". The agent may widen its
 * own "agent" tab to "shared" and make no other change; every other change is the member's.
 */
export type Access = "shared" | "agent" | "user" | "review";
export type Opener = "member" | "agent";
export const ACCESS_MODES: readonly Access[] = ["shared", "agent", "user", "review"];
export const defaultAccess = (opener: Opener): Access => (opener === "agent" ? "agent" : "shared");

export interface TabState {
  id: string;
  location: ResourceLocation;
  title: string;
  pluginId: string | null; // null for a new tab
  access: Access;
  opener: Opener;
  sidecar: string | null; // workspace-relative path of its .inplan.md, null when it has none (plan.md, new tab)
}

export interface MenuItem {
  id: string;
  label: string;
  /** "danger" items ask first (Delete file). */
  tone?: "danger";
  /** A checkbox item (Show toolbar). */
  checked?: boolean;
}

/** What a plugin's render receives. */
export interface TabContext {
  tab: TabState;
  /** Zoom as a factor (1 = 100%), driven by the toolbar. */
  zoom: number;
  /** Ask the host for something only it can do (files, the live browser, Google). Resolves with its answer. */
  host<T = unknown>(request: HostRequest): Promise<T>;
  /** Tell the shell the tab's title changed (a page's own title, a file renamed). */
  setTitle(title: string): void;
  /** The member started commenting (the shell then shows the toolbar). */
  startedCommenting(): void;
  // ----- additions for the shell (additive; the shell provides them) -----
  /** Report how many comments the tab has; the toolbar shows it. */
  setCommentCount(count: number): void;
  /** Called after `zoom` or `tab` changed (both are live getters on this object); dispose to stop listening. */
  onChange(listener: () => void): Disposable;
}

export interface Disposable { dispose(): void }

export interface ViewerPlugin {
  id: string; // "markdown", "image", "html", "pdf", "office", "google", "radiowright"
  /** How well this plugin handles a location: 0 = not at all; the highest score wins. */
  match(location: ResourceLocation): number;
  /** Render the tab into host (an element the shell owns); dispose removes everything it added. */
  render(host: HTMLElement, ctx: TabContext): Disposable;
  /** Items this plugin adds to the tab menu, above the common ones (Download, Copy path/link, Reload, Close). */
  menu?(ctx: TabContext): MenuItem[];
  onMenu?(itemId: string, ctx: TabContext): void | Promise<void>;
  /** Access modes the plugin supports; absent = none (the menu shows no Access group). */
  access?: readonly Access[];
  /** A small icon: an SVG string, or a URL (favicon). */
  icon?(location: ResourceLocation): string;
  // ----- additions for the shell (additive, optional) -----
  /** Open the plugin's comment panel (the toolbar's comment count). Absent = the count is not a button. */
  openComments?(ctx: TabContext): void;
  /** Find text in the tab (the toolbar's Find). Absent = the shell searches its own document with window.find. */
  find?(query: string, ctx: TabContext): void;
}

/**
 * A plugin the embedding page provides (AgentPool's radiowright). It is a descriptor only: no host code runs inside
 * inplan's origin. Its view is a frame whose URL the host supplies, and its menu actions go back to the host.
 */
export interface HostPluginDescriptor {
  id: string;
  /** Which locations it takes: URL patterns (http(s) origins or "*" for any web URL). */
  urls: readonly string[];
  score: number;
  label: string;
  icon?: string;
  menu?: readonly MenuItem[];
  access?: readonly Access[];
}

// ---------- host bridge (window.postMessage; the shell checks event.origin against the host origin it was given) ----------

/** Requests inplan sends the host. Every one carries an id; the host answers with { type: "inplan:answer", id, ok, value|error }. */
export type HostRequest =
  | { op: "file.read"; path: string } // -> { url: string } a URL the shell may frame or fetch for that file
  | { op: "file.download"; path: string } // -> void
  | { op: "file.delete"; path: string } // -> void (the shell asks the member first)
  | { op: "files.recent" } // -> { paths: string[] } for the new tab's suggestions
  | { op: "browser.view"; url: string } // -> { url: string | null, notice?: string } the frame for a host plugin's tab
  | { op: "browser.stop" } // -> void
  | { op: "google.open"; path: string } // -> { url: string } a Google Docs/Sheets/Slides copy of an Office file
  | { op: "plugin.menu"; pluginId: string; itemId: string; tabId: string }; // -> void

/** Host -> inplan. */
export type HostMessage =
  | { type: "inplan:open"; location: ResourceLocation; opener: Opener; auto?: boolean } // auto: opened for the member, may be held back
  | { type: "inplan:register-plugin"; plugin: HostPluginDescriptor }
  | { type: "inplan:set-access"; tabId: string; access: Access; by: Opener }
  | { type: "inplan:answer"; id: string; ok: boolean; value?: unknown; error?: string };

/** inplan -> host. */
export type ShellMessage =
  | { type: "inplan:ready"; version: 1 }
  | { type: "inplan:request"; id: string; request: HostRequest }
  | { type: "inplan:tabs"; tabs: TabState[]; selected: string | null } // after every change, for the host's own state
  | { type: "inplan:send-to-agent"; tabId: string }; // the toolbar's Send to agent (replaces Finish turn / Finish commenting)

// ---------- sidecar naming (implemented in sidecar.ts) ----------
//   file "docs/report.docx"    -> "docs/report.docx.inplan.md"
//   url  "https://a.com/x?y=1" -> ".ap-plan/web/url_a.com_<first 12 hex of sha256(url)>.inplan.md", the full URL in front matter
//   plan                       -> none (plan.md is its own document)
//   legacy review docs (".ap-plan/reviews/<name>.review.html", ".ap-plan/reviews/file-<hex>.md") stay readable and are
//   migrated to this scheme when opened.
export interface SidecarNaming {
  sidecarPath(location: ResourceLocation): string | null;
}
