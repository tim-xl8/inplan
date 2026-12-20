// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Office viewer frame: a srcdoc document in an opaque-origin sandbox (`sandbox="allow-scripts"`, no
// allow-same-origin, popups, forms or top navigation). Its CSP admits only the inline scripts carrying this frame's
// nonce (the pinned renderers and the runtime below), and nothing may be fetched: images and fonts come from the
// file itself as data:/blob: URLs. The document is inert data the renderers draw; it can't script, fetch, open
// windows or navigate the shell.
//
// Protocol (window.postMessage; each side checks event.source):
//   frame -> shell { type: "inplan-office:ready" }                       the runtime is listening
//   shell -> frame { type: "inplan-office:file", kind, bytes, zoom }     the file (ArrayBuffer, transferred)
//   shell -> frame { type: "inplan-office:zoom", zoom }                  the toolbar zoom changed
//   frame -> shell { type: "inplan-office:rendered" } | { type: "inplan-office:error" }

import type { OfficeKind } from "./sources";

export const MSG = {
  ready: "inplan-office:ready",
  file: "inplan-office:file",
  zoom: "inplan-office:zoom",
  rendered: "inplan-office:rendered",
  error: "inplan-office:error",
} as const;

/** The frame's sandbox tokens: scripts (the renderers) in an opaque origin, nothing else. */
export const FRAME_SANDBOX = "allow-scripts";

export function frameCsp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "font-src data: blob:",
    "media-src data: blob:",
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
}

export function makeNonce(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/** Script text safe inside an inline <script>: no "</script" closes it early, no "<!--" changes how it parses. */
export function inlineSafe(code: string): string {
  return code.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--");
}

// Runs inside the frame after the renderers. Plain ES2020, no imports: it is inlined as text.
export const FRAME_RUNTIME = String.raw`
(function () {
  "use strict";
  var MSG = ${JSON.stringify(MSG)};
  var parentWin = window.parent;
  var doc = document.getElementById("doc");
  var MAX_ROWS = 2000, MAX_COLS = 200, MAX_SHEETS = 200, SLIDE_WIDTH = 960;
  var zoom = 1;
  var fitters = [];
  function post(type) { parentWin.postMessage({ type: type }, "*"); }
  function refit() { fitters.forEach(function (f) { f(); }); }
  // Fit a fixed-width rendering (a Word page, a slide) to the frame's width, then apply the toolbar zoom.
  function fitWidth(target, natural) {
    var apply = function () {
      var width = natural();
      if (!width) return;
      var fit = Math.min(1, Math.max(0.2, (window.innerWidth - 8) / width));
      target.style.zoom = String(fit * zoom);
    };
    fitters.push(apply);
    apply();
  }
  window.addEventListener("resize", refit);
  // The file's own links never navigate the frame; in-document anchors (#...) still work.
  document.addEventListener("click", function (event) {
    var link = event.target && event.target.closest ? event.target.closest("a[href]") : null;
    if (link && (link.getAttribute("href") || "").charAt(0) !== "#") event.preventDefault();
  }, true);
  document.addEventListener("submit", function (event) { event.preventDefault(); }, true);

  async function renderDocx(bytes) {
    await window.docx.renderAsync(bytes, doc, null, {
      inWrapper: true, useBase64URL: true, breakPages: true, ignoreLastRenderedPageBreak: true,
      renderHeaders: true, renderFooters: true, renderFootnotes: true, renderEndnotes: true, experimental: true,
    });
    var wrapper = doc.querySelector(".docx-wrapper");
    if (!wrapper) throw new Error("no pages");
    fitWidth(wrapper, function () {
      var pages = Array.prototype.slice.call(wrapper.querySelectorAll(":scope > section"));
      return pages.length ? Math.max.apply(null, pages.map(function (p) { return p.offsetWidth; })) + 32 : 0;
    });
  }

  async function renderPptx(bytes) {
    var box = document.createElement("div");
    box.className = "office-slides";
    doc.append(box);
    var viewer = window.pptxPreview.init(box, { width: SLIDE_WIDTH, height: SLIDE_WIDTH * 0.5625, mode: "list" });
    await viewer.preview(bytes.buffer);
    fitWidth(box, function () { return SLIDE_WIDTH + 16; });
  }

  function column(index) {
    var label = "";
    for (var n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) label = String.fromCharCode(65 + (n - 1) % 26) + label;
    return label;
  }

  function renderXlsx(bytes) {
    var XLSX = window.XLSX;
    var book = XLSX.read(bytes, { type: "array", sheetRows: MAX_ROWS + 1, cellHTML: false, cellFormula: false, bookVBA: false });
    var total = book.SheetNames.length;
    var names = book.SheetNames.slice(0, MAX_SHEETS);
    if (!names.length) throw new Error("no sheets");
    var tabs = document.createElement("div");
    tabs.className = "sheet-tabs";
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "Sheets");
    var note = document.createElement("div");
    note.className = "sheet-note";
    var grid = document.createElement("div");
    grid.className = "sheet";
    grid.tabIndex = 0;
    var buttons = names.map(function (name, index) {
      var b = document.createElement("button");
      b.type = "button";
      b.setAttribute("role", "tab");
      b.textContent = name;
      b.addEventListener("click", function () { show(index); });
      return b;
    });
    tabs.append.apply(tabs, buttons);
    function show(index) {
      buttons.forEach(function (b, i) { b.setAttribute("aria-selected", String(i === index)); });
      var sheet = book.Sheets[names[index]];
      var rows = sheet ? XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: "", blankrows: true }) : [];
      var origin = { r: 0, c: 0 };
      try { if (sheet && sheet["!ref"]) origin = XLSX.utils.decode_range(sheet["!ref"]).s; } catch (e) { /* keep A1 */ }
      var width = Math.min(MAX_COLS, rows.reduce(function (m, row) { return Math.max(m, row.length); }, 0));
      var shown = rows.slice(0, MAX_ROWS);
      var cut = rows.length > MAX_ROWS || rows.some(function (row) { return row.length > MAX_COLS; });
      note.textContent = shown.length
        ? shown.length + (shown.length === 1 ? " row" : " rows") + " × " + width + (width === 1 ? " column" : " columns") +
          (cut ? " · Showing the first " + MAX_ROWS + " rows and " + MAX_COLS + " columns. Download the file to see all data." : "")
        : "This sheet is empty.";
      var table = document.createElement("table");
      var head = table.createTHead().insertRow();
      head.append(document.createElement("th"));
      for (var c = 0; c < width; c++) {
        var th = document.createElement("th");
        th.scope = "col";
        th.textContent = column(origin.c + c);
        head.append(th);
      }
      var body = table.createTBody();
      shown.forEach(function (row, r) {
        var tr = body.insertRow();
        var rh = document.createElement("th");
        rh.scope = "row";
        rh.textContent = String(origin.r + r + 1);
        tr.append(rh);
        for (var c2 = 0; c2 < width; c2++) {
          var td = tr.insertCell();
          var value = row[c2] === undefined || row[c2] === null ? "" : String(row[c2]);
          td.textContent = value;
          if (/^[+-]?[\d,]*\.?\d+%?$/.test(value)) td.className = "n";
        }
      });
      grid.replaceChildren(table);
      grid.scrollTop = grid.scrollLeft = 0;
    }
    if (total > MAX_SHEETS) {
      var omitted = document.createElement("div");
      omitted.className = "sheet-note";
      omitted.textContent = "Showing the first " + MAX_SHEETS + " of " + total + " sheets. Download the file to see all sheets.";
      doc.append(omitted);
    }
    doc.append(tabs, note, grid);
    if (names.length < 2) tabs.hidden = true;
    show(0);
    fitters.push(function () { doc.style.zoom = String(zoom); });
    refit();
  }

  var started = false;
  window.addEventListener("message", function (event) {
    if (event.source !== parentWin) return;
    var data = event.data || {};
    if (data.type === MSG.zoom && typeof data.zoom === "number" && data.zoom > 0) {
      zoom = data.zoom;
      refit();
      return;
    }
    if (data.type !== MSG.file || started) return;
    started = true;
    if (typeof data.zoom === "number" && data.zoom > 0) zoom = data.zoom;
    var render = { docx: renderDocx, pptx: renderPptx, xlsx: renderXlsx }[data.kind];
    Promise.resolve()
      .then(function () {
        if (!render || !(data.bytes instanceof ArrayBuffer)) throw new Error("bad file");
        return render(new Uint8Array(data.bytes));
      })
      .then(function () { post(MSG.rendered); }, function () { doc.replaceChildren(); post(MSG.error); });
  });
  post(MSG.ready);
})();
`;

const STYLE =
  ":root{color-scheme:light}html,body{margin:0}body{background:#e9e8ee;color:#1a1929;font:14px/1.45 system-ui,sans-serif}" +
  // docx-preview: pages as sheets of paper on a grey desk.
  ".docx-wrapper{background:#e9e8ee!important;padding:16px!important}.docx-wrapper>section.docx{box-shadow:0 1px 6px rgba(0,0,0,.25)!important;margin-bottom:16px!important}" +
  // pptx-preview: one slide after another, fitted to the frame by the runtime.
  ".office-slides{padding:14px 8px}.office-slides>div{height:auto!important;max-width:100%;background:transparent!important;overflow:visible!important}" +
  ".office-slides .pptx-preview-slide-wrapper{margin:0 auto 14px!important;box-shadow:0 1px 6px rgba(0,0,0,.25)}" +
  // Spreadsheets: sheet tabs and a sticky-header grid.
  ".sheet-tabs{position:sticky;top:0;z-index:4;display:flex;gap:4px;overflow-x:auto;padding:6px 8px;background:#f4f3f8;border-bottom:1px solid #d6d4e0}.sheet-tabs[hidden]{display:none}" +
  ".sheet-tabs button{flex:none;white-space:nowrap;font:inherit;font-size:12px;border:1px solid #d6d4e0;background:#fff;border-radius:4px;padding:3px 10px;cursor:pointer}" +
  ".sheet-tabs button[aria-selected=true]{background:#196043;border-color:#196043;color:#fff}" +
  ".sheet-note{padding:6px 10px;color:#4b4a5c;font-size:12px}" +
  ".sheet{overflow:auto;background:#fff}.sheet table{border-collapse:separate;border-spacing:0;width:max-content;min-width:100%;font-size:13px}" +
  ".sheet th,.sheet td{border-right:1px solid #e1e0e8;border-bottom:1px solid #e1e0e8;padding:3px 8px;text-align:left;vertical-align:top;white-space:pre-wrap;max-width:28rem;overflow-wrap:anywhere}" +
  ".sheet thead th{position:sticky;top:0;background:#eef0ec;color:#4b4a5c;font-weight:600;text-align:center;z-index:2}" +
  ".sheet tbody th{position:sticky;left:0;background:#f4f5f2;color:#4b4a5c;font-weight:500;text-align:right;z-index:1}" +
  ".sheet thead th:first-child{left:0;z-index:3}.sheet td.n{text-align:right;font-variant-numeric:tabular-nums}";

const LABELS: Record<OfficeKind, string> = { docx: "Word document", pptx: "Presentation", xlsx: "Spreadsheet" };

/** The frame's whole document: CSP first, then the renderers and the runtime, each under the nonce. */
export function frameDocument(kind: OfficeKind, scripts: readonly string[], nonce: string): string {
  const tags = [...scripts, FRAME_RUNTIME].map((code) => `<script nonce="${nonce}">${inlineSafe(code)}</script>`).join("");
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="${frameCsp(nonce)}">` +
    '<meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>${LABELS[kind]}</title><style>${STYLE}</style></head>` +
    `<body><div id="doc"></div>${tags}</body></html>`
  );
}
