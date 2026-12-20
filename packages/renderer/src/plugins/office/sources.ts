// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The pinned Office renderers (the same versions AgentPool's chat preview uses), as script text for the viewer
// frame. They run only inside the sandboxed, opaque-origin frame (frame.ts), never in the shell's origin, so each is
// loaded as text (Vite `?raw`) on first use and inlined under the frame's CSP nonce.
//   docx: jszip 3.10.1 + docx-preview 0.4.1     pptx: pptx-preview 1.0.7 (bundles its own zip reader)
//   xlsx: SheetJS 0.20.3 (xlsx.full.min.js, from cdn.sheetjs.com)

export type OfficeKind = "docx" | "pptx" | "xlsx";

/**
 * docx-preview's package exports expose only its ES module build, which imports "jszip" by name. The frame has no
 * module resolution, so turn that build into a classic script: the import reads the JSZip global the jszip script
 * set, and the exports become `window.docx` (the UMD build's global). Throws if the pinned build's shape changed.
 */
export function docxPreviewAsScript(esm: string): string {
  const importRe = /import\s*([A-Za-z_$][\w$]*)\s*from\s*["']jszip["'];?/;
  const exportRe = /export\s*\{([^}]*)\}\s*;?/;
  const imp = importRe.exec(esm);
  const exp = exportRe.exec(esm);
  if (!imp || !exp) throw new Error("docx-preview build has an unexpected shape");
  const names = exp[1]!
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const m = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(part);
      if (!m) throw new Error("docx-preview build has an unexpected export");
      return `${m[2] ?? m[1]}:${m[1]}`;
    });
  const body = esm.replace(importRe, `var ${imp[1]}=window.JSZip;`).replace(exportRe, `window.docx={${names.join(",")}};`);
  return `(function(){${body}\n})();`;
}

const cache = new Map<OfficeKind, Promise<string[]>>();

async function load(kind: OfficeKind): Promise<string[]> {
  try {
    return await loadScripts(kind);
  } catch (cause) {
    throw new Error(
      `The ${kind} renderer could not be loaded. The Office plugin needs a bundler that resolves "?raw" imports (Vite); see plugins/index.ts.`,
      { cause },
    );
  }
}

async function loadScripts(kind: OfficeKind): Promise<string[]> {
  switch (kind) {
    case "docx": {
      // "docx-preview" resolves through its exports' import condition to dist/docx-preview.mjs.
      const [jszip, docx] = await Promise.all([import("jszip/dist/jszip.min.js?raw"), import("docx-preview?raw")]);
      return [jszip.default, docxPreviewAsScript(docx.default)];
    }
    case "pptx":
      return [(await import("pptx-preview/dist/pptx-preview.umd.js?raw")).default];
    case "xlsx":
      return [(await import("xlsx/dist/xlsx.full.min.js?raw")).default];
  }
}

/** The renderer scripts for a kind, in load order. Cached; a failed load is retried next time. */
export function rendererScripts(kind: OfficeKind): Promise<string[]> {
  let p = cache.get(kind);
  if (!p) {
    p = load(kind);
    cache.set(kind, p);
    p.catch(() => cache.delete(kind));
  }
  return p;
}
