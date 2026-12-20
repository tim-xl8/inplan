// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { FRAME_RUNTIME, MSG, frameCsp, frameDocument, inlineSafe, makeNonce } from "../src/plugins/office/frame";
import { docxPreviewAsScript, rendererScripts, type OfficeKind } from "../src/plugins/office/sources";

/** Parses as a classic script (throws on a syntax error), without running it. */
const parses = (code: string) => new Function(code);

describe("office frame document", () => {
  it("allows only nonce'd scripts and no network", () => {
    const csp = frameCsp("N0nce");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'nonce-N0nce'");
    expect(csp).not.toMatch(/unsafe-eval|strict-dynamic|https?:|\*/);
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("base-uri 'none'");
  });

  it("makes unguessable nonces", () => {
    const a = makeNonce();
    expect(a).toMatch(/^[A-Za-z0-9+/=]{24}$/);
    expect(makeNonce()).not.toBe(a);
  });

  it("keeps inline script text from closing its tag or opening a comment", () => {
    const safe = inlineSafe('var a="</script><script>x()</SCRIPT>"; var b="<!--";');
    expect(safe).not.toMatch(/<\/script/i);
    expect(safe).not.toContain("<!--");
    // Inside strings the escapes mean the same text.
    expect(new Function(`${safe}; return a + b;`)()).toBe("</script><script>x()</SCRIPT><!--");
  });

  it("puts the CSP first and nonce'd scripts in order: renderers, then the runtime", () => {
    const html = frameDocument("xlsx", ["/*one*/", "/*two*/"], "abc");
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html.indexOf("Content-Security-Policy")).toBeLessThan(html.indexOf("<script"));
    expect(html.indexOf("/*one*/")).toBeLessThan(html.indexOf("/*two*/"));
    expect(html.indexOf("/*two*/")).toBeLessThan(html.indexOf(MSG.ready));
    expect(html.match(/<script nonce="abc">/g)?.length).toBe(3);
    expect(html.match(/<script/g)?.length).toBe(3);
    expect(html).toContain("<title>Spreadsheet</title>");
  });

  it("has a runtime that parses and speaks the protocol", () => {
    expect(() => parses(FRAME_RUNTIME)).not.toThrow();
    for (const type of Object.values(MSG)) expect(FRAME_RUNTIME).toContain(type);
    expect(FRAME_RUNTIME).toContain("event.source !== parentWin");
  });
});

describe("docx-preview as a classic script", () => {
  it("wires the jszip import to the JSZip global and the exports to window.docx", () => {
    const esm = "import JSZip from 'jszip';\nfunction renderAsync(){return JSZip}\nconst defaultOptions={};\nexport { defaultOptions, renderAsync as render };";
    const out = docxPreviewAsScript(esm);
    expect(out).not.toMatch(/\bimport\b|\bexport\b/);
    const window = { JSZip: "zip" } as { JSZip: string; docx?: { render(): string; defaultOptions: object } };
    new Function("window", out)(window);
    expect(window.docx?.render()).toBe("zip");
    expect(window.docx?.defaultOptions).toEqual({});
  });

  it("refuses a build whose shape changed", () => {
    expect(() => docxPreviewAsScript("export { a };")).toThrow();
    expect(() => docxPreviewAsScript("import x from 'jszip'; const a = 1;")).toThrow();
  });
});

// The real pinned renderers, as the frame receives them: each must parse once inlined.
describe("pinned renderer scripts", () => {
  it.each<[OfficeKind, RegExp]>([
    ["docx", /window\.docx=\{.*renderAsync:/s],
    ["pptx", /pptxPreview/],
    ["xlsx", /XLSX/],
  ])("%s loads and parses", async (kind, marker) => {
    const scripts = await rendererScripts(kind);
    expect(scripts.length).toBeGreaterThan(0);
    for (const s of scripts) expect(() => parses(inlineSafe(s))).not.toThrow();
    expect(scripts.join("\n")).toMatch(marker);
    if (kind === "docx") expect(scripts[0]).toMatch(/JSZip/);
  }, 60_000);
});
