// SPDX-License-Identifier: AGPL-3.0-or-later
// Vite's `?raw` suffix: the file's text as a string (the pinned Office renderers are inlined into the viewer frame).
declare module "*?raw" {
  const text: string;
  export default text;
}
