// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Public surface of the inplan renderer. Hosts (the Electron app, the web edition)
// provide an `Api` implementation on `window.api`, then mount `<App />`.

export { App, AppRoot } from "./App";
// Hosts that augment the base api (the desktop merges the verified live-collab binding at startup)
// install it here, since `window.api` is a frozen contextBridge property and can't be reassigned.
export { setHostApi } from "./api";
export { createMemoryApi } from "./memoryApi";
export { createMemoryCommentStore, reconcileComments, orderComments } from "./commentStore";
export type { CommentStore } from "./commentStore";
export { TURN_MODE, resolveMode } from "./mode";
export type { ModeDescriptor, ModePolicy } from "./mode";
export { renderMarkdown } from "./markdown";
export { isInternalDocLink, resolveDocPath } from "./links";
// Host-binding helper: build a highest-precedence keymap with the renderer's own CodeMirror instance
// (a host can't safely build CM extensions itself — see cmExtensions.ts).
export { highestPrecKeymap } from "./cmExtensions";
// Line-diff utilities — pure (no DOM/state), reused by hosts to render version-vs-current diffs.
export { lineSegments, isChange } from "./textdiff";
export type { DiffSegment } from "./textdiff";
export { ProfileMenu } from "./ProfileMenu";
export { AgentIndicator } from "./AgentIndicator";
// The English base catalog — hosts register it (and key their own locales off it).
export { EN as enCatalog } from "./i18n";
export type {
  Api,
  Cadence,
  Acceptance,
  SaveOptions,
  Settings,
  DocPayload,
  EditorBinding,
  SidePanelSpec,
  SidePanelContext,
  AgentLocation,
  AgentPolicy,
  ProfileMenuItem,
  ProfileState,
  ProfileController,
  Catalog,
  I18nState,
  I18nController,
} from "./api";

export { ReviewView } from "./review/ReviewView";
export { createRadioWrightAdapter, type PageAdapter } from "./review/adapter";

// The workspace shell: tabs over viewer plugins, driven by the embedding page through the host bridge
// (contract in @inplan/core workspace/contract.ts). Hosts mount <WorkspaceShell hostOrigin hostWindow />.
export { WorkspaceShell, ZOOM_STEPS, type WorkspaceShellProps } from "./workspace/WorkspaceShell";
export { defaultBuiltins, markdownPlugin, imagePlugin, htmlPlugin, pdfPlugin, hostPlugin } from "./workspace/plugins";
export { HostBridge, HostRequestError, REQUEST_TIMEOUT_MS } from "./workspace/bridge";

// The Office and Google viewer plugins are NOT exported here: they are the package's "./plugins" entry
// (src/plugins/index.ts), because the Office one loads its renderers through Vite-style `?raw` imports. A host that
// doesn't use them (or doesn't bundle with Vite) never takes that requirement.
