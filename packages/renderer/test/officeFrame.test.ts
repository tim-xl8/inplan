// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, it, vi } from "vitest";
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

  it("has a runtime that parses as a classic script (its behavior is tested below)", () => {
    expect(() => parses(FRAME_RUNTIME)).not.toThrow();
  });
});

// The runtime itself, run against a detached document and a stand-in window: the test plays the shell (the parent) and
// the renderer libraries (window.XLSX, window.docx, window.pptxPreview).
type Handler = (event: unknown) => void;
interface FrameOptions {
  XLSX?: unknown;
  docx?: unknown;
  pptxPreview?: unknown;
  innerWidth?: number;
  /** The runtime source to run (default: the real one), for a variant with smaller caps. */
  runtime?: string;
}
function runFrame(options: FrameOptions = {}) {
  const doc = document.implementation.createHTMLDocument("frame");
  doc.body.innerHTML = '<div id="doc"></div>';
  const handlers: Record<string, Handler[]> = {};
  const parent = { postMessage: vi.fn() };
  const win = {
    parent,
    innerWidth: options.innerWidth ?? 1000,
    addEventListener: (type: string, fn: Handler) => (handlers[type] ||= []).push(fn),
    XLSX: options.XLSX,
    docx: options.docx,
    pptxPreview: options.pptxPreview,
  };
  new Function("window", "document", options.runtime ?? FRAME_RUNTIME)(win, doc);
  const send = (data: unknown, source: unknown = parent) => (handlers.message ?? []).forEach((h) => h({ source, data }));
  const posted = () => parent.postMessage.mock.calls.map(([m]) => (m as { type: string }).type);
  return {
    doc,
    root: doc.getElementById("doc")!,
    parent,
    send,
    posted,
    resize: () => (handlers.resize ?? []).forEach((h) => h({})),
    file: (kind: string, extra: Record<string, unknown> = {}) => send({ type: MSG.file, kind, bytes: new ArrayBuffer(8), zoom: 1, ...extra }),
    settled: () => vi.waitFor(() => expect(posted().some((t) => t === MSG.rendered || t === MSG.error)).toBe(true)),
  };
}

/** A SheetJS stand-in: each sheet is { rows, ref }, which sheet_to_json and decode_range read back. */
function fakeXlsx(sheets: Record<string, string[][]>, origin = { r: 0, c: 0 }) {
  return {
    read: vi.fn(() => ({
      SheetNames: Object.keys(sheets),
      Sheets: Object.fromEntries(Object.entries(sheets).map(([name, rows]) => [name, { rows, "!ref": "A1:B2" }])),
    })),
    utils: {
      sheet_to_json: vi.fn((sheet: { rows: string[][] }) => sheet.rows),
      decode_range: vi.fn(() => ({ s: origin })),
    },
  };
}
const headers = (root: HTMLElement) => [...root.querySelectorAll("thead th")].map((th) => th.textContent);
const bodyRows = (root: HTMLElement) => [...root.querySelectorAll("tbody tr")];
const note = (root: HTMLElement) => root.querySelector(".sheet-note")!.textContent;

describe("office frame runtime: protocol", () => {
  it("says it is ready, and renders nothing until the file arrives", () => {
    const f = runFrame({ XLSX: fakeXlsx({ A: [["x"]] }) });
    expect(f.parent.postMessage).toHaveBeenCalledWith({ type: MSG.ready }, "*");
    expect(f.root.childNodes.length).toBe(0);
  });

  it("only listens to its parent: a file or zoom from anywhere else is ignored, and a real one still works after", async () => {
    const xlsx = fakeXlsx({ A: [["x"]] });
    const f = runFrame({ XLSX: xlsx });
    const stranger = {};
    f.send({ type: MSG.file, kind: "xlsx", bytes: new ArrayBuffer(8), zoom: 1 }, stranger);
    f.send({ type: MSG.zoom, zoom: 3 }, stranger);
    await new Promise((r) => setTimeout(r, 0));
    expect(xlsx.read).not.toHaveBeenCalled();
    expect(f.posted()).toEqual([MSG.ready]);
    f.file("xlsx");
    await f.settled();
    expect(xlsx.read).toHaveBeenCalledTimes(1);
    expect(f.root.style.zoom).toBe("1");
  });

  it("takes only the first file", async () => {
    const xlsx = fakeXlsx({ A: [["x"]] });
    const f = runFrame({ XLSX: xlsx });
    f.file("xlsx");
    await f.settled();
    f.file("xlsx");
    await new Promise((r) => setTimeout(r, 0));
    expect(xlsx.read).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an unknown kind", { kind: "exe" }],
    ["bytes that are not an ArrayBuffer", { bytes: "text" }],
    ["no bytes", { bytes: undefined }],
  ])("reports an error, and leaves nothing drawn, for %s", async (_name, extra) => {
    const f = runFrame({ XLSX: fakeXlsx({ A: [["x"]] }) });
    f.file("xlsx", extra);
    await f.settled();
    expect(f.posted()).toEqual([MSG.ready, MSG.error]);
    expect(f.root.childNodes.length).toBe(0);
  });

  it("reports an error when the renderer throws, and when there are no sheets", async () => {
    const throwing = runFrame({ XLSX: { read: () => { throw new Error("corrupt"); }, utils: {} } });
    throwing.file("xlsx");
    await throwing.settled();
    expect(throwing.posted()).toEqual([MSG.ready, MSG.error]);
    const empty = runFrame({ XLSX: fakeXlsx({}) });
    empty.file("xlsx");
    await empty.settled();
    expect(empty.posted()).toEqual([MSG.ready, MSG.error]);
    expect(empty.root.childNodes.length).toBe(0);
  });

  it("follows the toolbar zoom, and ignores a zoom that is not a positive number", async () => {
    const f = runFrame({ XLSX: fakeXlsx({ A: [["x"]] }) });
    f.file("xlsx", { zoom: 1.25 });
    await f.settled();
    expect(f.root.style.zoom).toBe("1.25");
    f.send({ type: MSG.zoom, zoom: 0.5 });
    expect(f.root.style.zoom).toBe("0.5");
    for (const bad of [0, -1, "2", null, Number.NaN]) f.send({ type: MSG.zoom, zoom: bad });
    expect(f.root.style.zoom).toBe("0.5");
  });

  it("never lets the file's own links navigate the frame or its forms submit, but keeps in-document anchors", async () => {
    const f = runFrame({ XLSX: fakeXlsx({ A: [["x"]] }) });
    f.file("xlsx");
    await f.settled();
    const click = (href: string) => {
      const a = f.doc.createElement("a");
      a.setAttribute("href", href);
      f.doc.body.append(a);
      const event = new MouseEvent("click", { bubbles: true, cancelable: true });
      a.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(click("https://evil.test/")).toBe(true);
    expect(click("javascript:alert(1)")).toBe(true);
    expect(click("page.html")).toBe(true);
    expect(click("#section")).toBe(false);
    const form = f.doc.createElement("form");
    f.doc.body.append(form);
    const submit = new Event("submit", { bubbles: true, cancelable: true });
    form.dispatchEvent(submit);
    expect(submit.defaultPrevented).toBe(true);
  });
});

describe("office frame runtime: spreadsheets", () => {
  it("draws a table per sheet with column letters, row numbers and right-aligned numbers, and switches sheets", async () => {
    const f = runFrame({ XLSX: fakeXlsx({ Pricing: [["Plan", "Seats"], ["Team", "10"], ["Pro", "1,250.5"]], Empty: [] }) });
    f.file("xlsx");
    await f.settled();
    expect(headers(f.root)).toEqual(["", "A", "B"]);
    expect(bodyRows(f.root).map((tr) => [...tr.children].map((c) => c.textContent))).toEqual([["1", "Plan", "Seats"], ["2", "Team", "10"], ["3", "Pro", "1,250.5"]]);
    expect([...f.root.querySelectorAll("td.n")].map((td) => td.textContent)).toEqual(["10", "1,250.5"]);
    expect(note(f.root)).toBe("3 rows × 2 columns");
    const [first, second] = [...f.root.querySelectorAll<HTMLButtonElement>('.sheet-tabs button[role="tab"]')];
    expect([first!.textContent, first!.getAttribute("aria-selected"), second!.getAttribute("aria-selected")]).toEqual(["Pricing", "true", "false"]);
    second!.click();
    expect(note(f.root)).toBe("This sheet is empty.");
    expect(f.root.querySelector("table")!.querySelectorAll("tbody tr").length).toBe(0);
    expect([first!.getAttribute("aria-selected"), second!.getAttribute("aria-selected")]).toEqual(["false", "true"]);
  });

  it("hides the sheet tabs for a single sheet", async () => {
    const f = runFrame({ XLSX: fakeXlsx({ Only: [["x"]] }) });
    f.file("xlsx");
    await f.settled();
    expect(f.root.querySelector<HTMLElement>(".sheet-tabs")!.hidden).toBe(true);
  });

  it.each([
    [0, 27, ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P", "Q", "R", "S", "T", "U", "V", "W", "X", "Y", "Z", "AA"]],
    [24, 4, ["Y", "Z", "AA", "AB"]],
    [700, 3, ["ZY", "ZZ", "AAA"]],
  ])("labels columns from the sheet's own origin %i: %i columns", async (c, width, labels) => {
    const f = runFrame({ XLSX: fakeXlsx({ A: [Array.from({ length: width }, (_, i) => String(i))] }, { r: 0, c }) });
    f.file("xlsx");
    await f.settled();
    expect(headers(f.root)).toEqual(["", ...labels]);
  });

  it("numbers rows from the sheet's own origin", async () => {
    const f = runFrame({ XLSX: fakeXlsx({ A: [["x"], ["y"]] }, { r: 4, c: 0 }) });
    f.file("xlsx");
    await f.settled();
    expect(bodyRows(f.root).map((tr) => tr.firstElementChild!.textContent)).toEqual(["5", "6"]);
  });

  it("keeps A1 when the sheet's range can't be read", async () => {
    const xlsx = fakeXlsx({ A: [["x"]] });
    xlsx.utils.decode_range.mockImplementation(() => { throw new Error("bad ref"); });
    const f = runFrame({ XLSX: xlsx });
    f.file("xlsx");
    await f.settled();
    expect(headers(f.root)).toEqual(["", "A"]);
    expect(bodyRows(f.root)[0]!.firstElementChild!.textContent).toBe("1");
  });

  // One render at the real caps (2001 rows is the slow part under happy-dom); the exact boundary is checked with the
  // runtime's constants lowered, which is the same code at a size the test can afford.
  it("shows at most 2000 rows, and says so", async () => {
    const rows = Array.from({ length: 2001 }, (_, i) => [String(i)]);
    const f = runFrame({ XLSX: fakeXlsx({ A: rows }) });
    f.file("xlsx");
    await f.settled();
    expect(bodyRows(f.root).length).toBe(2000);
    expect(note(f.root)).toBe("2000 rows × 1 column · Showing the first 2000 rows and 200 columns. Download the file to see all data.");
  }, 60_000);

  it("shows at most 200 columns, and says so", async () => {
    const f = runFrame({ XLSX: fakeXlsx({ A: [Array.from({ length: 201 }, (_, i) => String(i))] }) });
    f.file("xlsx");
    await f.settled();
    expect(headers(f.root).length).toBe(1 + 200);
    expect(bodyRows(f.root)[0]!.children.length).toBe(1 + 200);
    expect(note(f.root)).toContain("Showing the first 2000 rows and 200 columns");
  });

  it("cuts exactly past the cap: at the cap nothing is said, one past it is", async () => {
    expect(FRAME_RUNTIME).toContain("MAX_ROWS = 2000, MAX_COLS = 200, MAX_SHEETS = 200");
    const small = FRAME_RUNTIME.replace("MAX_ROWS = 2000, MAX_COLS = 200, MAX_SHEETS = 200", "MAX_ROWS = 3, MAX_COLS = 2, MAX_SHEETS = 200");
    const at = runFrame({ XLSX: fakeXlsx({ A: [["a", "b"], ["c", "d"], ["e", "f"]] }), runtime: small });
    at.file("xlsx");
    await at.settled();
    expect(note(at.root)).toBe("3 rows × 2 columns");
    const past = runFrame({ XLSX: fakeXlsx({ A: [["a", "b", "x"], ["c", "d"], ["e", "f"], ["g", "h"]] }), runtime: small });
    past.file("xlsx");
    await past.settled();
    expect(bodyRows(past.root).length).toBe(3);
    expect(headers(past.root)).toEqual(["", "A", "B"]);
    expect(note(past.root)).toBe("3 rows × 2 columns · Showing the first 3 rows and 2 columns. Download the file to see all data.");
  });

  it("shows at most 200 sheets, and says so", async () => {
    const sheets = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`S${i}`, [["x"]]]));
    const f = runFrame({ XLSX: fakeXlsx(sheets) });
    f.file("xlsx");
    await f.settled();
    expect(f.root.querySelectorAll('.sheet-tabs button[role="tab"]').length).toBe(200);
    expect([...f.root.querySelectorAll(".sheet-note")].map((n) => n.textContent)).toContain("Showing the first 200 of 201 sheets. Download the file to see all sheets.");
  });

  it("treats cell text as text, never as markup", async () => {
    const f = runFrame({ XLSX: fakeXlsx({ A: [['<img src=x onerror="alert(1)">', "<b>bold</b>"]] }) });
    f.file("xlsx");
    await f.settled();
    expect(f.root.querySelector("img, b")).toBeNull();
    expect(bodyRows(f.root)[0]!.children[1]!.textContent).toBe('<img src=x onerror="alert(1)">');
  });
});

describe("office frame runtime: documents and slides", () => {
  it("draws a Word document and fits its pages to the frame at the toolbar zoom", async () => {
    const renderAsync = vi.fn(async (_bytes: unknown, host: HTMLElement, _styles: unknown, _options: unknown) => {
      host.innerHTML = '<div class="docx-wrapper"><section></section><section></section></div>';
    });
    const f = runFrame({ docx: { renderAsync }, innerWidth: 1000 });
    f.file("docx", { zoom: 2 });
    await f.settled();
    expect(renderAsync).toHaveBeenCalledTimes(1);
    expect(renderAsync.mock.calls[0]![0]).toBeInstanceOf(Uint8Array);
    expect(renderAsync.mock.calls[0]![2]).toBeNull();
    expect(renderAsync.mock.calls[0]![3]).toMatchObject({ inWrapper: true, useBase64URL: true });
    const wrapper = f.root.querySelector<HTMLElement>(".docx-wrapper")!;
    expect(wrapper.style.zoom).toBe("2");
    f.send({ type: MSG.zoom, zoom: 0.5 });
    expect(wrapper.style.zoom).toBe("0.5");
  });

  it("reports an error when the Word renderer draws no pages", async () => {
    const f = runFrame({ docx: { renderAsync: async () => {} } });
    f.file("docx");
    await f.settled();
    expect(f.posted()).toEqual([MSG.ready, MSG.error]);
    expect(f.root.childNodes.length).toBe(0);
  });

  it("draws slides at a fixed width, scaled to a narrow frame, and refits on resize", async () => {
    const preview = vi.fn(async (_bytes: ArrayBuffer) => {});
    const init = vi.fn((_box: HTMLElement, _options: object) => ({ preview }));
    const f = runFrame({ pptxPreview: { init }, innerWidth: 488 });
    f.file("pptx");
    await f.settled();
    expect(init.mock.calls[0]![1]).toMatchObject({ width: 960, height: 540, mode: "list" });
    expect(preview.mock.calls[0]![0]).toBeInstanceOf(ArrayBuffer);
    const slides = f.root.querySelector<HTMLElement>(".office-slides")!;
    expect(Number(slides.style.zoom)).toBeCloseTo((488 - 8) / 976, 5);
    f.send({ type: MSG.zoom, zoom: 2 });
    expect(Number(slides.style.zoom)).toBeCloseTo(((488 - 8) / 976) * 2, 5);
    (f as unknown as { resize(): void }).resize();
    expect(Number(slides.style.zoom)).toBeCloseTo(((488 - 8) / 976) * 2, 5);
  });

  it("never scales a slide deck up, and never below a fifth", async () => {
    const wide = runFrame({ pptxPreview: { init: () => ({ preview: async () => {} }) }, innerWidth: 4000 });
    wide.file("pptx");
    await wide.settled();
    expect(wide.root.querySelector<HTMLElement>(".office-slides")!.style.zoom).toBe("1");
    const narrow = runFrame({ pptxPreview: { init: () => ({ preview: async () => {} }) }, innerWidth: 50 });
    narrow.file("pptx");
    await narrow.settled();
    expect(narrow.root.querySelector<HTMLElement>(".office-slides")!.style.zoom).toBe("0.2");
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

// The real pinned renderers, as the frame receives them. They are imported through Vite's `?raw` (vitest resolves it
// with no extra configuration: this runs under the repo's vitest.config.ts as it is). Each must parse once inlined,
// and, run as classic scripts the way the frame runs them, must expose the global the runtime calls.
describe("pinned renderer scripts", () => {
  const globals = globalThis as Record<string, unknown>;
  afterEach(() => {
    for (const name of ["JSZip", "docx", "pptxPreview", "XLSX"]) delete globals[name];
  });
  const exposed = (name: string, member: string) => typeof (globals[name] as Record<string, unknown> | undefined)?.[member];

  it.each<[OfficeKind, string, string]>([
    ["docx", "docx", "renderAsync"],
    ["pptx", "pptxPreview", "init"],
    ["xlsx", "XLSX", "read"],
  ])("%s loads, parses inlined, and exposes window.%s.%s", async (kind, name, member) => {
    const scripts = await rendererScripts(kind);
    expect(scripts.length).toBe(kind === "docx" ? 2 : 1);
    for (const s of scripts) expect(() => parses(inlineSafe(s))).not.toThrow();
    for (const s of scripts) (0, eval)(s);
    expect(exposed(name, member)).toBe("function");
    if (kind === "docx") expect(typeof globals.JSZip).toBe("function");
    if (kind === "xlsx") expect(exposed("XLSX", "utils")).toBe("object");
  }, 60_000);
});
