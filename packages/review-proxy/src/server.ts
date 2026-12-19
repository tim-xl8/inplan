// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The loopback HTTP server both proxies share: random port on 127.0.0.1, a per-session token, GET
// and HEAD only, and the picker script. What a request for a page does is the `handle` callback's.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { errorPage, pickerScript, PICKER_PATH } from "./inject";

export interface ProxyOptions {
  /** Origin of the page that frames the proxy (the editor): the only origin the picker talks to or believes. */
  hostOrigin: string;
  /**
   * SameSite of the token cookie. The default `Strict` needs the host page to be same-site with the
   * proxy (127.0.0.1); an editor that runs from another site (localhost, say) needs `None`,
   * which is sent as `SameSite=None; Secure` (browsers allow that on loopback http).
   */
  sameSite?: "Strict" | "None";
}

export interface ReviewProxy {
  /** Open this: the proxy's address for the page, carrying the session token. */
  url: string;
  /** `http://127.0.0.1:<port>`: what the host page passes as the picker's origin to the adapter. */
  origin: string;
  close(): Promise<void>;
}

export interface Ctx {
  hostOrigin: string;
  /** The proxy's own origin and the name of its token cookie. */
  origin: string;
  cookieName: string;
  /** Path and query of the request, with the session token removed. */
  path: string;
  send(status: number, headers: Record<string, string | string[]>, body?: string | Buffer): void;
  fail(status: number, code: string, message: string): void;
}

export type Handler = (req: IncomingMessage, res: ServerResponse, ctx: Ctx) => void | Promise<void>;

/**
 * `hostOrigin` must be one exact http(s) origin, never `*`. A page loaded from disk (`file://`) cannot be
 * one: its origin is opaque, and a frame cannot postMessage to it except with `*` (Chromium delivers
 * nothing for a `file://` target origin), so an editor window must be served from http(s) to host a review.
 */
export function checkHostOrigin(hostOrigin: string): void {
  let ok = false;
  try {
    const u = new URL(hostOrigin);
    ok = (u.protocol === "http:" || u.protocol === "https:") && u.origin === hostOrigin;
  } catch {
    /* not a URL */
  }
  if (!ok) throw new Error(`review proxy: hostOrigin must be a single origin like https://host:port, got "${hostOrigin}"`);
}

const safeEqual = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export async function startServer(opts: ProxyOptions & { targetOrigin: string; startPath: string; handle: Handler }): Promise<ReviewProxy> {
  checkHostOrigin(opts.hostOrigin);
  const token = randomBytes(24).toString("base64url");
  const sameSite = opts.sameSite ?? "Strict";
  let port = 0;
  const cookieName = () => `inplan_review_${port}`; // cookies are shared across ports of a host, so key by port

  const server: Server = createServer((req, res) => {
    const send: Ctx["send"] = (status, headers, body) => {
      res.writeHead(status, headers);
      res.end(body);
    };
    const fail: Ctx["fail"] = (status, code, message) => {
      send(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-inplan-review-error": code, "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'" }, errorPage(code, message, opts.hostOrigin));
    };
    void (async () => {
      const host = req.headers.host ?? "";
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return fail(403, "forbidden", "Request refused.");
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      const cookies = Object.fromEntries((req.headers.cookie ?? "").split(/;\s*/).map((c) => [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1)] as const));
      const authed = safeEqual(cookies[cookieName()] ?? "", token);

      const t = url.searchParams.get("t");
      if (t !== null && safeEqual(t, token)) {
        // First visit: trade the token in the URL for a cookie, then drop it from the address.
        url.searchParams.delete("t");
        const attrs = sameSite === "None" ? "SameSite=None; Secure" : "SameSite=Strict";
        return send(302, { location: url.pathname + url.search, "set-cookie": `${cookieName()}=${token}; Path=/; HttpOnly; ${attrs}`, "cache-control": "no-store" });
      }
      if (!authed) return fail(403, "forbidden", "Request refused.");
      if (req.method !== "GET" && req.method !== "HEAD") return send(405, { allow: "GET, HEAD" });

      if (url.pathname === PICKER_PATH) {
        return send(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" }, req.method === "HEAD" ? undefined : pickerScript({ hostOrigin: opts.hostOrigin, targetOrigin: opts.targetOrigin }));
      }
      await opts.handle(req, res, { hostOrigin: opts.hostOrigin, origin: `http://127.0.0.1:${port}`, cookieName: cookieName(), path: url.pathname + url.search, send, fail });
    })().catch(() => {
      if (!res.headersSent) fail(500, "internal", "The proxy hit an unexpected error.");
      else res.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  const sep = opts.startPath.includes("?") ? "&" : "?";
  return {
    url: `${origin}${opts.startPath}${sep}t=${token}`,
    origin,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
