// SPDX-License-Identifier: AGPL-3.0-or-later
import { request, createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ReviewProxy } from "../src/index";

export interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
}

/** A plain HTTP site standing in for a cross-origin page. Records what it was asked. */
export async function startSite(handler: (req: IncomingMessage, res: ServerResponse, origin: string) => void): Promise<{ origin: string; seen: Seen[]; close(): Promise<void> }> {
  const seen: Seen[] = [];
  let origin = "";
  const server: Server = createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
    handler(req, res, origin);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, seen, close: () => new Promise<void>((r) => (server.close(() => r()), server.closeAllConnections())) };
}

export interface Reply {
  status: number;
  headers: IncomingMessage["headers"];
  body: Buffer;
  text: string;
}

/** A raw request to the proxy (no URL normalisation, no redirects followed), with an optional cookie. */
export function raw(proxy: Pick<ReviewProxy, "origin">, path: string, o: { method?: string; cookie?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
  const u = new URL(proxy.origin);
  return new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, path, method: o.method ?? "GET", headers: { ...(o.cookie ? { cookie: o.cookie } : {}), ...o.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const body = Buffer.concat(chunks);
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, text: body.toString("utf8") });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

/** Do what the browser does first: visit the token URL and keep the cookie it gets. */
export async function login(proxy: ReviewProxy): Promise<{ cookie: string; first: Reply }> {
  const u = new URL(proxy.url);
  const first = await raw(proxy, u.pathname + u.search);
  const set = first.headers["set-cookie"]?.[0] ?? "";
  return { cookie: set.split(";")[0]!, first };
}
