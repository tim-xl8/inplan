// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the proxy changes in a page it serves: its CSP (so the picker can run and the page can be
// framed) and its HTML (a <script> tag for the picker). Pure functions, unit-tested on their own.

import pickerSource from "./picker.js?raw";

export const PICKER_PATH = "/__inplan_picker.js";

/** The picker with its config filled in: for a page (`targetOrigin` is the real site, shown in a comment's url), or for
 *  RadioWright's viewer, which drives it from around the page. */
export function pickerScript(cfg: { hostOrigin: string; targetOrigin: string } | { viewer: true }): string {
  return pickerSource.replace("__INPLAN_PICKER_CFG__", JSON.stringify(cfg).replace(/</g, "\\u003c"));
}

const NONCE = /'nonce-([^']+)'/;

export interface RelaxedCsp {
  /** The headers to send (the framing restrictions gone, the picker allowed to run); empty if none. */
  values: string[];
  /** A script nonce the page's policy requires, which the injected tag must carry. */
  nonce: string | undefined;
}

/**
 * Relax Content-Security-Policy header values so the page can be framed and the picker can run:
 * drops `frame-ancestors`, `sandbox`, `upgrade-insecure-requests` (the proxy is plain http),
 * `block-all-mixed-content` and `require-trusted-types-for`; lets scripts load from the proxy
 * itself (`'self'`); and if the policy uses `'strict-dynamic'` without a nonce, drops that (it
 * would make `'self'` meaningless). Everything else in the policy still applies.
 */
export function relaxCsp(headers: string[]): RelaxedCsp {
  let nonce: string | undefined;
  const values: string[] = [];
  for (const header of headers) {
    const out: string[] = [];
    const directives = header.split(";").map((d) => d.trim()).filter(Boolean);
    const hasNonce = directives.some((d) => /^(script-src|script-src-elem|default-src)\s/i.test(d) && NONCE.test(d));
    for (const d of directives) {
      const name = d.split(/\s+/)[0]!.toLowerCase();
      if (["frame-ancestors", "sandbox", "upgrade-insecure-requests", "block-all-mixed-content", "require-trusted-types-for"].includes(name)) continue;
      if (name === "script-src" || name === "script-src-elem" || name === "default-src") {
        nonce ??= NONCE.exec(d)?.[1];
        let tokens = d.split(/\s+/).slice(1);
        if (!hasNonce) tokens = tokens.filter((t) => t.toLowerCase() !== "'strict-dynamic'");
        tokens = tokens.filter((t) => t.toLowerCase() !== "'none'"); // 'none' next to other sources is ignored anyway
        if (!tokens.includes("'self'")) tokens.push("'self'");
        out.push([name, ...tokens].join(" "));
        continue;
      }
      out.push(d);
    }
    if (out.length) values.push(out.join("; "));
  }
  return { values, nonce };
}

const META_CSP = /<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy(?:-report-only)?["']?[^>]*>/gi;

/**
 * Put the picker's script tag into an HTML document: after `<head>`, else after `<html>`, else
 * after the doctype, else first. Works on bytes read as latin1, so any ASCII-compatible encoding
 * survives untouched. `<meta http-equiv=content-security-policy>` tags are removed (a page cannot
 * be allowed to veto the picker from inside the document).
 */
export function injectPicker(html: Buffer, nonce?: string): Buffer {
  let s = html.toString("latin1").replace(META_CSP, "");
  const tag = `<script src="${PICKER_PATH}"${nonce ? ` nonce="${nonce.replace(/[^\w+/=-]/g, "")}"` : ""}></script>`;
  const at = (re: RegExp): number => {
    const m = re.exec(s);
    return m ? m.index + m[0].length : -1;
  };
  let i = at(/<head(?:\s[^>]*)?>/i);
  if (i < 0) i = at(/<html(?:\s[^>]*)?>/i);
  if (i < 0) i = at(/^\s*<!doctype[^>]*>/i);
  if (i < 0) i = 0;
  s = s.slice(0, i) + tag + s.slice(i);
  return Buffer.from(s, "latin1");
}

export const isHtml = (contentType: string | undefined): boolean => /^\s*(text\/html|application\/xhtml\+xml)\b/i.test(contentType ?? "");

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** The page the proxy shows when it cannot serve what was asked for. The status is never 2xx and the
 *  page tells the framing host (`op: 'error'`), so the review view can offer "open without comments". */
export function errorPage(code: string, message: string, hostOrigin: string): string {
  const msg = JSON.stringify({ rw: "comment", op: "error", code, message }).replace(/</g, "\\u003c");
  return `<!doctype html><meta charset="utf-8"><title>Cannot show this page</title>
<style>body{font:14px system-ui,sans-serif;margin:2rem;color:#333}code{background:#eee;padding:0 .3em}</style>
<h1>Cannot show this page here</h1><p>${esc(message)}</p><p><small>Error <code>${esc(code)}</code></small></p>
<script>if(window.parent!==window)window.parent.postMessage(${msg},${JSON.stringify(hostOrigin)})</script>`;
}
