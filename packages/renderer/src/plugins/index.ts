// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `@inplan/renderer/plugins`: the Office and Google viewer plugins for the workspace shell (contract in
// @inplan/core workspace/contract.ts), as an opt-in entry.
//
//   import { WorkspaceShell, defaultBuiltins } from "@inplan/renderer";
//   import { officePlugin, googlePlugin } from "@inplan/renderer/plugins";
//   <WorkspaceShell builtins={[...defaultBuiltins, officePlugin, googlePlugin]} ... />
//
// Build requirement: the Office plugin loads its pinned renderers (docx-preview, jszip, pptx-preview, SheetJS) as
// text through `import("...?raw")`, only when an Office file is opened. This entry therefore needs a consumer built
// with Vite (or any bundler that resolves `?raw` to the file's text); the package build leaves those imports for it
// (tsup.config.ts). A host without that still loads this entry, but Office tabs then show their error state, and the
// reason is logged. The Google plugin has no such requirement. Nothing here is imported by `@inplan/renderer` itself.

export { officePlugin, officeKind, OFFICE_SCORE, OFFICE_FAILED, OFFICE_RENDER_TIMEOUT_MS, type OfficeKind } from "./office";
export { googlePlugin, parseGoogleUrl, GOOGLE_SCORE, GOOGLE_LOAD_TIMEOUT_MS, type GoogleDoc, type GoogleKind } from "./google";
export { OPEN_IN_GOOGLE } from "./shared";
