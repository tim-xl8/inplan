// SPDX-License-Identifier: AGPL-3.0-or-later

import { networkInterfaces } from "node:os";
import { connect } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { startReviewProxy, startReviewSource, type ReviewProxy } from "../src/index";
import { login, raw, startSite } from "./helpers";

const HOST = "http://localhost:5173";
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

const PAGE = `<!doctype html><html><head><title>T</title><meta http-equiv="Content-Security-Policy" content="default-src 'none'"></head><body><h1 id="x">Hi</h1></body></html>`;

async function setup(handler?: Parameters<typeof startSite>[0], opts: { hostOrigin?: string } = {}) {
  const site = await startSite(
    handler ??
      ((req, res, origin) => {
        const url = req.url ?? "/";
        if (url.startsWith("/page")) {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY", "content-security-policy": "default-src 'self'; script-src 'self' 'nonce-abc123' 'strict-dynamic'; frame-ancestors 'none'; upgrade-insecure-requests; img-src https:", etag: '"v1"' });
          res.end(PAGE);
        } else if (url === "/json") {
          res.writeHead(200, { "content-type": "application/json", "content-length": "14" });
          res.end('{"a":"<head>"}');
        } else if (url === "/redir-same") {
          res.writeHead(302, { location: "/page?from=redir" });
          res.end();
        } else if (url === "/redir-abs") {
          res.writeHead(301, { location: `${origin}/page#frag` });
          res.end();
        } else if (url === "/redir-off") {
          res.writeHead(302, { location: "http://example.invalid/steal" });
          res.end();
        } else if (url === "/redir-sub") {
          res.writeHead(302, { location: `http://localhost:${new URL(origin).port}/page` }); // same port, other host name
          res.end();
        } else if (url === "/gz") {
          res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" });
          res.end(gzipSync(PAGE));
        } else if (url === "/nohead") {
          res.writeHead(200, { "content-type": "text/html" });
          res.end("<!DOCTYPE html><p>bare</p>");
        } else if (url === "/headers") {
          res.writeHead(200, { "content-type": "application/json", "set-cookie": ["sid=1; Domain=example.com; Path=/; Secure; HttpOnly", "other=2; SameSite=None; Secure"] });
          res.end("{}");
        } else {
          res.writeHead(404, { "content-type": "text/html" });
          res.end("<html><head></head><body>nope</body></html>");
        }
      }),
  );
  closers.push(site.close);
  const proxy = await startReviewProxy({ target: `${site.origin}/page?x=1`, hostOrigin: opts.hostOrigin ?? HOST });
  closers.push(proxy.close);
  const { cookie } = await login(proxy);
  return { site, proxy, cookie };
}

describe("token and loopback", () => {
  it("binds to 127.0.0.1 on a random port and refuses other interfaces", async () => {
    const { proxy } = await setup();
    const u = new URL(proxy.origin);
    expect(u.hostname).toBe("127.0.0.1");
    expect(Number(u.port)).toBeGreaterThan(0);
    const other = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal);
    if (other) {
      const refused = await new Promise<boolean>((resolve) => {
        const s = connect({ host: other.address, port: Number(u.port) });
        s.once("connect", () => (s.destroy(), resolve(false)));
        s.once("error", () => resolve(true));
      });
      expect(refused).toBe(true);
    }
  });

  it("two proxies get different ports and tokens", async () => {
    const a = await setup();
    const b = await setup();
    expect(a.proxy.origin).not.toBe(b.proxy.origin);
    expect(new URL(a.proxy.url).searchParams.get("t")).not.toBe(new URL(b.proxy.url).searchParams.get("t"));
  });

  it("answers 403 without the token, with a wrong token and with another proxy's cookie", async () => {
    const { proxy, cookie, site } = await setup();
    const before = site.seen.length;
    expect((await raw(proxy, "/page")).status).toBe(403);
    expect((await raw(proxy, "/page?t=wrong")).status).toBe(403);
    expect((await raw(proxy, "/page", { cookie: "inplan_review_1=abc" })).status).toBe(403);
    expect((await raw(proxy, "/__inplan_picker.js")).status).toBe(403);
    expect(site.seen.length).toBe(before); // nothing reached the site
    expect((await raw(proxy, "/page", { cookie })).status).toBe(200);
  });

  it("trades the token for an HttpOnly SameSite=Strict cookie and a clean address", async () => {
    const { proxy } = await setup();
    const { first } = await login(proxy);
    expect(first.status).toBe(302);
    const set = first.headers["set-cookie"]![0]!;
    expect(set).toMatch(/HttpOnly/);
    expect(set).toMatch(/SameSite=Strict/);
    expect(first.headers.location).toBe("/page?x=1");
  });

  it("can issue a SameSite=None; Secure cookie for an editor on another site", async () => {
    const site = await startSite((_q, res) => void res.end("x"));
    closers.push(site.close);
    const proxy = await startReviewProxy({ target: site.origin + "/", hostOrigin: HOST, sameSite: "None" });
    closers.push(proxy.close);
    const { first } = await login(proxy);
    expect(first.headers["set-cookie"]![0]).toMatch(/SameSite=None; Secure/);
  });

  it("keeps a page's own ?t= parameter once logged in, and refuses a wrong Host header (DNS rebinding)", async () => {
    const { proxy, cookie, site } = await setup();
    await raw(proxy, "/page?t=5", { cookie });
    expect(site.seen.at(-1)!.url).toBe("/page?t=5");
    expect((await raw(proxy, "/page", { cookie, headers: { host: "evil.test" } })).status).toBe(403);
  });

  it("rejects a hostOrigin that is not one exact origin (never '*')", async () => {
    for (const bad of ["*", "", "file://", "null", "localhost:5173", "http://localhost:5173/", "ftp://x", "http://a.test/path"]) {
      await expect(startReviewProxy({ target: "http://127.0.0.1:1/", hostOrigin: bad })).rejects.toThrow(/hostOrigin/);
    }
  });
});

describe("forwarding", () => {
  it("forwards GET and HEAD with the same path and query, to the one origin", async () => {
    const { proxy, cookie, site } = await setup();
    await raw(proxy, "/page?a=1&b=two", { cookie });
    expect(site.seen.at(-1)).toMatchObject({ method: "GET", url: "/page?a=1&b=two" });
    expect(site.seen.at(-1)!.headers.host).toBe(new URL(site.origin).host);
    const head = await raw(proxy, "/page", { cookie, method: "HEAD" });
    expect(head.status).toBe(200);
    expect(site.seen.at(-1)!.method).toBe("HEAD");
  });

  it("refuses every other method with 405 and never forwards it", async () => {
    const { proxy, cookie, site } = await setup();
    const before = site.seen.length;
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
      const r = await raw(proxy, "/page", { cookie, method });
      expect(r.status, method).toBe(405);
      expect(r.headers.allow).toBe("GET, HEAD");
    }
    expect(site.seen.length).toBe(before);
  });

  it("does not leak its own cookie to the site, and asks for identity encoding", async () => {
    const { proxy, cookie, site } = await setup();
    await raw(proxy, "/page", { cookie: `${cookie}; sid=9`, headers: { "accept-encoding": "gzip, br", referer: `${proxy.origin}/page` } });
    const h = site.seen.at(-1)!.headers;
    expect(h.cookie).toBe("sid=9");
    expect(h["accept-encoding"]).toBe("identity");
    expect(h.referer).toBe(`${site.origin}/page`);
  });

  it("makes the site's cookies storable on the proxy (no Domain, no Secure unless SameSite=None)", async () => {
    const { proxy, cookie } = await setup();
    const r = await raw(proxy, "/headers", { cookie });
    expect(r.headers["set-cookie"]).toEqual(["sid=1; Path=/; HttpOnly", "other=2; SameSite=None; Secure"]);
  });

  it("shows an error page (502, recognizable header, tells the host) when the site is unreachable", async () => {
    const site = await startSite((_q, res) => void res.end("x"));
    const proxy = await startReviewProxy({ target: site.origin + "/", hostOrigin: HOST });
    closers.push(proxy.close);
    const { cookie } = await login(proxy);
    await site.close();
    const r = await raw(proxy, "/", { cookie });
    expect(r.status).toBe(502);
    expect(r.headers["x-inplan-review-error"]).toBe("unreachable");
    expect(r.text).toContain('"op":"error"');
    expect(r.text).toContain(JSON.stringify(HOST));
  });
});

describe("headers", () => {
  it("strips X-Frame-Options and frame-ancestors, lets the picker run, and keeps the rest of the CSP", async () => {
    const { proxy, cookie } = await setup();
    const r = await raw(proxy, "/page", { cookie });
    expect(r.headers["x-frame-options"]).toBeUndefined();
    const csp = r.headers["content-security-policy"] as string;
    expect(csp).not.toMatch(/frame-ancestors/);
    expect(csp).not.toMatch(/upgrade-insecure-requests/);
    expect(csp).toMatch(/default-src 'self'/);
    expect(csp).toMatch(/img-src https:/);
    expect(csp).toMatch(/script-src 'self' 'nonce-abc123' 'strict-dynamic'/); // nonce policy: strict-dynamic stays, the tag gets the nonce
    expect(r.text).toContain('<script src="/__inplan_picker.js" nonce="abc123"></script>');
  });
});

describe("redirects", () => {
  it("rewrites a same-origin Location (relative or absolute) back onto the proxy", async () => {
    const { proxy, cookie } = await setup();
    expect((await raw(proxy, "/redir-same", { cookie })).headers.location).toBe("/page?from=redir");
    const abs = await raw(proxy, "/redir-abs", { cookie });
    expect(abs.status).toBe(301);
    expect(abs.headers.location).toBe("/page#frag");
  });

  it("refuses a redirect to another host, or another host name for the same server, with an error page", async () => {
    const { proxy, cookie } = await setup();
    for (const p of ["/redir-off", "/redir-sub"]) {
      const r = await raw(proxy, p, { cookie });
      expect(r.status, p).toBe(502);
      expect(r.headers["x-inplan-review-error"]).toBe("redirect-off-origin");
      expect(r.headers.location).toBeUndefined();
    }
  });
});

describe("injection", () => {
  it("injects the picker right after <head> in HTML, and drops the page's meta CSP", async () => {
    const { proxy, cookie } = await setup();
    const r = await raw(proxy, "/page", { cookie });
    expect(r.text).toContain('<head><script src="/__inplan_picker.js" nonce="abc123"></script><title>');
    expect(r.text).not.toMatch(/http-equiv/i);
    expect(r.headers["content-length"]).toBe(String(r.body.length));
    expect(r.headers["cache-control"]).toBe("no-store");
  });

  it("decodes a content-encoded page before injecting; leaves a page without <head> valid (after the doctype)", async () => {
    const { proxy, cookie } = await setup();
    const gz = await raw(proxy, "/gz", { cookie });
    expect(gz.headers["content-encoding"]).toBeUndefined();
    expect(gz.text).toContain("__inplan_picker.js");
    expect(gz.text).toContain("<h1");
    const bare = await raw(proxy, "/nohead", { cookie });
    expect(bare.text).toBe('<!DOCTYPE html><script src="/__inplan_picker.js"></script><p>bare</p>');
  });

  it("injects into error pages of the site too, but not into non-HTML", async () => {
    const { proxy, cookie } = await setup();
    const nf = await raw(proxy, "/missing", { cookie });
    expect(nf.status).toBe(404);
    expect(nf.text).toContain("__inplan_picker.js");
    const json = await raw(proxy, "/json", { cookie });
    expect(json.text).toBe('{"a":"<head>"}');
    expect(json.text).not.toContain("picker");
    expect(json.headers["content-length"]).toBe("14");
  });

  it("serves the picker with the host origin baked in and never a wildcard target", async () => {
    const { proxy, cookie, site } = await setup();
    const r = await raw(proxy, "/__inplan_picker.js", { cookie });
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toMatch(/javascript/);
    expect(r.text).toContain(`"targetOrigin":"${site.origin}"`);
    expect(r.text).toContain(`"hostOrigin":"${HOST}"`);
    expect(r.text).not.toMatch(/postMessage\([^)]*['"]\*['"]\)/);
    expect(r.text).not.toContain("__INPLAN_PICKER_CFG__");
  });
});

describe("startReviewSource", () => {
  it("picks the web proxy for URLs and reports the original as the fallback", async () => {
    const site = await startSite((_q, res) => void res.end("x"));
    closers.push(site.close);
    const s = await startReviewSource(site.origin + "/a", { hostOrigin: HOST, baseDir: "/tmp" });
    closers.push(s.close);
    expect(s.fallbackUrl).toBe(site.origin + "/a");
    expect(s.origin).toMatch(/^http:\/\/127\.0\.0\.1:/);
  });
});

export type { ReviewProxy };
