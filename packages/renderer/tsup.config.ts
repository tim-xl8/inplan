// SPDX-License-Identifier: AGPL-3.0-or-later
// Merged with the CLI flags in package.json's build script. `?raw` imports (the Office renderers' script text,
// src/plugins/office/sources.ts) stay as imports for the consuming Vite build to resolve; esbuild would otherwise
// bundle them as code.
export default {
  esbuildPlugins: [
    {
      name: "keep-raw-imports",
      setup(build: { onResolve(o: { filter: RegExp }, cb: (a: { path: string }) => { path: string; external: boolean }): void }) {
        build.onResolve({ filter: /\?raw$/ }, (args) => ({ path: args.path, external: true }));
      },
    },
  ],
};
