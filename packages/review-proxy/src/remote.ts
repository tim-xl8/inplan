// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Proxy for ONE web origin. Serves the page on loopback, forwards GET/HEAD to that origin only
// (same path and query), makes it frameable and lets the picker run, and injects the picker.

import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { request as httpsRequest } from "node:https";
import { brotliDecompress, gunzip, inflate } from "node:zlib";
import { promisify } from "node:util";
import { injectPicker, isHtml, relaxCsp } from "./inject";
import { startServer, type Ctx, type ProxyOptions, type ReviewProxy } from "./server";

const MAX_HTML = 20 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 15_000;
const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "proxy-authorization", "proxy-authenticate", "proxy-connection"]);
/** Headers that would keep the page from being framed by the editor or from running the picker. */
const DROPPED = new Set(["x-frame-options", "content-security-policy-report-only", "cross-origin-embedder-policy", "cross-origin-opener-policy", "cross-origin-resource-policy", "strict-transport-security", "report-to", "reporting-endpoints"]);

const decoders: Record<string, (b: Buffer) => Promise<Buffer>> = {
  gzip: promisify(gunzip),
  "x-gzip": promisify(gunzip),
  deflate: promisify(inflate),
  br: promisify(brotliDecompress),
};

export interface RemoteOptions extends ProxyOptions {
  /** The page to review, `http(s)://host[:port]/path?query`. Only this origin is ever contacted. */
  target: string;
}

export function parseTarget(target: string): URL {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    throw new Error(`review proxy: not a URL: ${target}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`review proxy: only http(s) pages can be proxied, got ${u.protocol}`);
  return u;
}

/** Forward-bound request headers: the browser's, minus hop-by-hop ones, our cookie and the proxy's own origin. */
export function upstreamHeaders(h: IncomingHttpHeaders, target: URL, proxyOrigin: string, cookieName: string): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined || HOP_BY_HOP.has(k) || k === "host" || k === "cookie" || k === "accept-encoding" || k === "if-none-match" || k === "if-modified-since" || k === "range") continue;
    out[k] = Array.isArray(v) ? v.join(", ") : k === "referer" || k === "origin" ? v.split(proxyOrigin).join(target.origin) : v;
  }
  const cookie = (h.cookie ?? "").split(/;\s*/).filter((c) => c && !c.startsWith(`${cookieName}=`)).join("; ");
  if (cookie) out.cookie = cookie;
  out.host = target.host;
  out["accept-encoding"] = "identity";
  return out;
}

/** A target's Set-Cookie made storable on the proxy's origin: no Domain, and no Secure on plain http. */
export function rewriteSetCookie(c: string): string {
  const parts = c.split(";").map((p) => p.trim());
  const keepSecure = parts.some((p) => /^samesite=none$/i.test(p));
  return parts.filter((p, i) => i === 0 || (!/^domain=/i.test(p) && (keepSecure || !/^secure$/i.test(p)))).join("; ");
}

export function startReviewProxy(opts: RemoteOptions): Promise<ReviewProxy> {
  const target = parseTarget(opts.target);
  const doRequest = target.protocol === "https:" ? httpsRequest : httpRequest;

  return startServer({
    ...opts,
    targetOrigin: target.origin,
    startPath: target.pathname + target.search,
    handle: (req, res, ctx) =>
      new Promise<void>((resolve) => {
        const up = doRequest(
          { protocol: target.protocol, hostname: target.hostname, port: target.port || undefined, method: req.method, path: ctx.path, headers: upstreamHeaders(req.headers, target, ctx.origin, ctx.cookieName), timeout: UPSTREAM_TIMEOUT_MS },
          (r) => {
            relay(r, res, req.method === "HEAD", target, ctx).then(resolve, () => {
              if (!res.headersSent) ctx.fail(502, "bad-response", "The page could not be read through the proxy.");
              else res.destroy();
              resolve();
            });
          },
        );
        up.on("timeout", () => up.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
        up.on("error", (e: NodeJS.ErrnoException) => {
          if (!res.headersSent) ctx.fail(502, e.code === "ETIMEDOUT" ? "timeout" : "unreachable", `Could not reach ${target.origin}${e.code ? ` (${e.code})` : ""}.`);
          else res.destroy();
          resolve();
        });
        up.end();
      }),
  });
}

async function readAll(r: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of r) {
    n += (c as Buffer).length;
    if (n > limit) throw new Error("too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

async function relay(r: IncomingMessage, res: ServerResponse, head: boolean, target: URL, ctx: Ctx): Promise<void> {
  const status = r.statusCode ?? 502;
  const headers: Record<string, string | string[]> = {};
  const csp: string[] = [];
  for (const [k, v] of Object.entries(r.headers)) {
    if (v === undefined || HOP_BY_HOP.has(k) || DROPPED.has(k)) continue;
    if (k === "content-security-policy") csp.push(...(Array.isArray(v) ? v : [v]));
    else if (k === "set-cookie") headers[k] = (v as string[]).map(rewriteSetCookie);
    else headers[k] = Array.isArray(v) ? v.join(", ") : v;
  }

  // Redirects stay on the one origin: a same-origin Location goes back through the proxy, any other is refused.
  const loc = r.headers.location;
  if (status >= 300 && status < 400 && loc) {
    r.resume();
    let next: URL | null = null;
    try {
      next = new URL(loc, target.origin + ctx.path);
    } catch {
      /* unparsable */
    }
    if (!next || next.origin !== target.origin) {
      return ctx.fail(502, "redirect-off-origin", `The page redirects to ${next ? next.origin : "an invalid address"}, which the review does not follow. Point the review document at the final address.`);
    }
    headers.location = next.pathname + next.search + next.hash;
    delete headers["content-length"];
    return ctx.send(status, headers);
  }

  const relaxed = relaxCsp(csp);
  if (relaxed.values.length) headers["content-security-policy"] = relaxed.values;

  if (!isHtml(r.headers["content-type"])) {
    res.writeHead(status, headers);
    await pipeline(r, res);
    return;
  }
  // A page: read it whole, undo any content-encoding, add the picker.
  headers["cache-control"] = "no-store";
  delete headers.etag;
  delete headers["last-modified"];
  delete headers["content-length"];
  if (head) {
    r.resume();
    delete headers["content-encoding"];
    return ctx.send(status, headers);
  }
  let body = await readAll(r, MAX_HTML);
  const enc = String(r.headers["content-encoding"] ?? "identity").toLowerCase();
  if (enc !== "identity") {
    const decode = decoders[enc];
    if (!decode) return ctx.fail(502, "bad-response", `The page uses an unsupported content-encoding (${enc}).`);
    body = await decode(body);
    delete headers["content-encoding"];
  }
  body = injectPicker(body, relaxed.nonce);
  headers["content-length"] = String(body.length);
  ctx.send(status, headers, body);
}
