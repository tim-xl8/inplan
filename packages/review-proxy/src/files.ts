// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Serves a local file, and the files next to it, from loopback with the same token and picker as the
// web proxy. Confined to the file's directory: no `..`, no dotfiles, no symlink that leads out.

import { createReadStream, realpathSync, statSync, readFileSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { basename, dirname, extname, join, sep } from "node:path";
import { injectPicker } from "./inject";
import { startServer, type ProxyOptions, type ReviewProxy } from "./server";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".xhtml": "application/xhtml+xml; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif", ".ico": "image/x-icon",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf", ".txt": "text/plain; charset=utf-8", ".map": "application/json", ".wasm": "application/wasm",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mp3": "audio/mpeg", ".pdf": "application/pdf",
};

export type Resolved = { ok: true; file: string } | { ok: false; status: 400 | 403 | 404 };

/**
 * Map a URL path to a file under `root` (a real path). Refuses `..`, NUL, dotfiles, and anything whose
 * real path (after symlinks) is outside `root`. `realpath` is a seam for tests.
 */
export function resolveInside(root: string, urlPath: string, realpath: (p: string) => string = realpathSync): Resolved {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return { ok: false, status: 400 };
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return { ok: false, status: 400 };
  const segments = decoded.split("/").filter((s) => s !== "");
  if (segments.some((s) => s === ".." || s === "." || s.startsWith("."))) return { ok: false, status: 403 };
  const inside = (p: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
  const real = (p: string): string | null => {
    try {
      return realpath(p);
    } catch {
      return null;
    }
  };
  let target = real(join(root, ...segments));
  if (target === null) return { ok: false, status: 404 };
  if (!inside(target)) return { ok: false, status: 403 };
  try {
    if (statSync(target).isDirectory()) {
      target = real(join(target, "index.html"));
      if (target === null) return { ok: false, status: 404 };
      if (!inside(target)) return { ok: false, status: 403 };
    }
    if (!statSync(target).isFile()) return { ok: false, status: 404 };
  } catch {
    return { ok: false, status: 404 };
  }
  return { ok: true, file: target };
}

export interface FileOptions extends ProxyOptions {
  /** The file to show; its directory is what can be served. */
  file: string;
}

export async function startFileReviewProxy(opts: FileOptions): Promise<ReviewProxy> {
  const real = realpathSync(opts.file);
  if (!statSync(real).isFile()) throw new Error(`review proxy: not a file: ${opts.file}`);
  const root = dirname(real);
  return startServer({
    ...opts,
    targetOrigin: "",
    startPath: "/" + encodeURIComponent(basename(real)),
    handle: async (req, res, ctx) => {
      const r = resolveInside(root, new URL(ctx.path, "http://x").pathname);
      if (!r.ok) return ctx.fail(r.status, r.status === 404 ? "not-found" : "forbidden", r.status === 404 ? "No such file." : "That path is outside the reviewed folder.");
      const type = TYPES[extname(r.file).toLowerCase()] ?? "application/octet-stream";
      const headers: Record<string, string> = { "content-type": type, "x-content-type-options": "nosniff", "cache-control": "no-store" };
      if (/^(text\/html|application\/xhtml)/.test(type)) {
        const body = injectPicker(readFileSync(r.file));
        return ctx.send(200, { ...headers, "content-length": String(body.length) }, req.method === "HEAD" ? undefined : body);
      }
      headers["content-length"] = String(statSync(r.file).size);
      res.writeHead(200, headers);
      if (req.method === "HEAD") return void res.end();
      await pipeline(createReadStream(r.file), res);
    },
  });
}
