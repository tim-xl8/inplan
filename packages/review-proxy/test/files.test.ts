// SPDX-License-Identifier: AGPL-3.0-or-later

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveInside, startFileReviewProxy, startReviewSource } from "../src/index";
import { login, raw } from "./helpers";

const HOST = "http://localhost:5173";
let dir: string;
let outside: string;
const closers: Array<() => Promise<void>> = [];

beforeEach(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rp-files-")));
  dir = join(base, "site");
  outside = join(base, "secret");
  mkdirSync(join(dir, "assets"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(dir, "index.html"), "<!doctype html><html><head><title>I</title></head><body><p>index</p></body></html>");
  writeFileSync(join(dir, "page.html"), "<html><head></head><body>page</body></html>");
  writeFileSync(join(dir, "assets", "a.css"), "body{color:red}");
  writeFileSync(join(dir, ".env"), "SECRET=1");
  writeFileSync(join(outside, "passwd"), "root");
});
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
  rmSync(join(dir, ".."), { recursive: true, force: true });
});

async function start(file = join(dir, "page.html")) {
  const proxy = await startFileReviewProxy({ file, hostOrigin: HOST });
  closers.push(proxy.close);
  const { cookie } = await login(proxy);
  return { proxy, cookie };
}

describe("file proxy", () => {
  it("serves the file with the picker injected, and its neighbours as they are", async () => {
    const { proxy, cookie } = await start();
    expect(new URL(proxy.url).pathname).toBe("/page.html");
    const page = await raw(proxy, "/page.html", { cookie });
    expect(page.status).toBe(200);
    expect(page.text).toBe('<html><head><script src="/__inplan_picker.js"></script></head><body>page</body></html>');
    const css = await raw(proxy, "/assets/a.css", { cookie });
    expect(css.text).toBe("body{color:red}");
    expect(css.headers["content-type"]).toMatch(/text\/css/);
    expect((await raw(proxy, "/", { cookie })).text).toContain("__inplan_picker.js"); // directory index
    expect((await raw(proxy, "/__inplan_picker.js", { cookie })).text).toContain(`"hostOrigin":"${HOST}"`);
  });

  it("needs the token and answers GET/HEAD only", async () => {
    const { proxy, cookie } = await start();
    expect((await raw(proxy, "/page.html")).status).toBe(403);
    expect((await raw(proxy, "/page.html", { cookie, method: "POST" })).status).toBe(405);
    expect((await raw(proxy, "/page.html", { cookie, method: "HEAD" })).status).toBe(200);
  });

  it("refuses .. in any spelling, dotfiles and a missing file", async () => {
    const { proxy, cookie } = await start();
    for (const p of ["/../secret/passwd", "/%2e%2e/secret/passwd", "/..%2fsecret%2fpasswd", "/assets/../../secret/passwd", "/assets/%2e%2e/%2e%2e/secret/passwd", "/.env", "/assets/..%5c..%5csecret"]) {
      const r = await raw(proxy, p, { cookie });
      expect([400, 403, 404], p).toContain(r.status);
      expect(r.text, p).not.toContain("root");
      expect(r.text, p).not.toContain("SECRET");
    }
    expect((await raw(proxy, "/nope.html", { cookie })).status).toBe(404);
    expect((await raw(proxy, "/%", { cookie })).status).toBe(400);
  });

  it("refuses a symlink that leaves the folder (and follows one that stays inside)", async (ctx) => {
    try {
      symlinkSync(join(outside, "passwd"), join(dir, "leak.txt"));
      symlinkSync(join(dir, "page.html"), join(dir, "alias.html"));
    } catch {
      return ctx.skip(); // this sandbox cannot create symlinks; resolveInside is covered with a fake realpath below
    }
    const { proxy, cookie } = await start();
    expect((await raw(proxy, "/leak.txt", { cookie })).status).toBe(403);
    expect((await raw(proxy, "/alias.html", { cookie })).status).toBe(200);
  });

  it("rejects a file source that does not exist", async () => {
    await expect(startFileReviewProxy({ file: join(dir, "missing.html"), hostOrigin: HOST })).rejects.toThrow();
    await expect(startFileReviewProxy({ file: dir, hostOrigin: HOST })).rejects.toThrow(/not a file/);
  });

  it("startReviewSource takes a relative path (against the review document's folder) or a file:// URL", async () => {
    const a = await startReviewSource("site/page.html", { hostOrigin: HOST, baseDir: join(dir, "..") });
    closers.push(a.close);
    expect(a.fallbackUrl).toBe(`file://${join(dir, "page.html")}`);
    const b = await startReviewSource(`file://${join(dir, "index.html")}`, { hostOrigin: HOST, baseDir: "/" });
    closers.push(b.close);
    expect(new URL(b.url).pathname).toBe("/index.html");
  });
});

describe("resolveInside", () => {
  const root = "/srv/site";
  const fs: Record<string, string> = { "/srv/site": "/srv/site", "/srv/site/a.html": "/srv/site/a.html", "/srv/site/link": "/etc/passwd", "/srv/site/near": "/srv/site-evil/x", "/srv/site/ok": "/srv/site/real/a.html" };
  const realpath = (p: string) => {
    if (fs[p]) return fs[p]!;
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  };
  it("refuses a link whose real path is outside, including a sibling that shares the prefix", () => {
    expect(resolveInside(root, "/link", realpath)).toEqual({ ok: false, status: 403 });
    expect(resolveInside(root, "/near", realpath)).toEqual({ ok: false, status: 403 });
  });
  it("resolves an in-folder alias to an existing file; a missing file is 404", () => {
    const file = join(dir, "page.html");
    const resolveAlias = (path: string) => realpathSync(path === join(dir, "alias.html") ? file : path);
    expect(resolveInside(dir, "/alias.html", resolveAlias)).toEqual({ ok: true, file });
    expect(resolveInside(dir, "/nothing", resolveAlias)).toEqual({ ok: false, status: 404 });
  });
  it("rejects traversal segments, dotfiles, NUL and bad escapes before touching the disk", () => {
    for (const [p, status] of [["/a/../b", 403], ["/.git/config", 403], ["/a%00", 400], ["/%E0%A4%A", 400], ["/a%5Cb", 400]] as const) expect(resolveInside(root, p, realpath)).toEqual({ ok: false, status });
  });
});
