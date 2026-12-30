// SPDX-License-Identifier: AGPL-3.0-or-later
//
// End to end in a real browser: a plain HTTP "cross-origin" site with hostile headers, the proxy in
// front of it, an editor-like host page whose iframe shows the proxy and which drives the picker with
// the editor's real createRadioWrightAdapter. Needs Playwright with chromium: set INPLAN_PLAYWRIGHT to
// its module path if `playwright` does not resolve; the suite is skipped when it cannot be loaded.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { build } from "esbuild";
import { startReviewProxy, type ReviewProxy } from "../src/index";
import { startSite } from "./helpers";

type Page = import("playwright").Page;
type Browser = import("playwright").Browser;
type BrowserContext = import("playwright").BrowserContext;

let chromium: { launch(o?: object): Promise<Browser> } | null = null;
try {
  chromium = (await import(/* @vite-ignore */ process.env.INPLAN_PLAYWRIGHT ?? "playwright")).chromium;
} catch {
  chromium = null;
}

const PAGE = `<!doctype html><html><head><title>Shop</title></head><body>
<h1 id="title">Balance</h1>
<p>First paragraph of the page.</p>
<button id="buy"><span id="label">Pay now</span></button>
<ul><li>Alpha</li><li>Beta</li><li>Gamma</li></ul>
<div><div><div class="deep">no id here</div></div></div>
<script src="/app.js"></script>
</body></html>`;
// A page script of the site's own: counts clicks, so the test can tell a click was swallowed.
const APP_JS = `window.clicks = 0; document.addEventListener('click', function () { window.clicks++; document.title = 'clicks ' + window.clicks; });`;

let site: Awaited<ReturnType<typeof startSite>>;
let hostServer: Server;
let evilServer: Server;
let hostBundle = "";
let browser: Browser;
const proxies: ReviewProxy[] = [];

const hostHtml = (proxyUrl: string, proxyOrigin: string) => `<!doctype html><meta charset="utf-8"><body style="margin:0">
<iframe id="f" src="${proxyUrl}" style="width:900px;height:600px;border:0"></iframe>
<script src="/host.js"></script>
<script>
  window.log = { picks: [], pins: [], states: [], errors: [], raw: [] };
  var frame = document.getElementById('f');
  window.adapter = Host.createRadioWrightAdapter(frame, ${JSON.stringify(proxyOrigin)});
  adapter.onPick(function (t) { log.picks.push(t); });
  adapter.onPinClick(function (id) { log.pins.push(id); });
  adapter.onStates(function (s) { log.states.push(s); });
  adapter.onError(function (e) { log.errors.push(e); });
  window.addEventListener('message', function (e) { log.raw.push({ origin: e.origin, data: e.data }); });
</script>`;

async function listen(handler: Parameters<typeof createServer>[1]): Promise<Server> {
  const s = createServer(handler);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return s;
}
const port = (s: Server) => (s.address() as AddressInfo).port;

// The host pages are served by one server that answers to a route per test (/<name>), set below.
const hostPages = new Map<string, string>();

beforeAll(async () => {
  if (!chromium) return;
  site = await startSite((req, res) => {
    const url = req.url ?? "/";
    // Everything a hostile site can send to stop being framed or scripted.
    const hostile = { "x-frame-options": "DENY", "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; upgrade-insecure-requests" };
    if (url === "/app.js") return void res.writeHead(200, { "content-type": "text/javascript" }).end(APP_JS);
    if (url === "/nonce") {
      return void res.writeHead(200, { "content-type": "text/html", "content-security-policy": "script-src 'nonce-n0nc3' 'strict-dynamic'; object-src 'none'; frame-ancestors 'none'" }).end(`<!doctype html><html><head><title>N</title></head><body><p id="p">nonce page</p><script nonce="n0nc3">window.clicks = 0</script></body></html>`);
    }
    if (url.startsWith("/page")) return void res.writeHead(200, { "content-type": "text/html", ...hostile }).end(PAGE);
    res.writeHead(404).end("nope");
  });
  const out = await build({ entryPoints: [fileURLToPath(new URL("./host-entry.ts", import.meta.url))], bundle: true, format: "iife", globalName: "Host", write: false, platform: "browser", logLevel: "silent" });
  hostBundle = out.outputFiles[0]!.text;
  hostServer = await listen((req, res) => {
    if (req.url === "/host.js") return void res.writeHead(200, { "content-type": "text/javascript" }).end(hostBundle);
    const html = hostPages.get((req.url ?? "").slice(1));
    html ? res.writeHead(200, { "content-type": "text/html" }).end(html) : res.writeHead(404).end();
  });
  evilServer = await listen((req, res) => {
    if (req.url === "/host.js") return void res.writeHead(200, { "content-type": "text/javascript" }).end(hostBundle);
    const html = hostPages.get((req.url ?? "").slice(1));
    html ? res.writeHead(200, { "content-type": "text/html" }).end(html) : res.writeHead(404).end();
  });
  browser = await chromium.launch();
}, 60_000);

// Each page is in a context of its own (no cookie or storage is shared between pages); one that a test leaves open, also
// by failing, is closed when the test ends.
const contexts: BrowserContext[] = [];
afterEach(async () => {
  await Promise.all(contexts.splice(0).map((c) => c.close().catch(() => {})));
});

afterAll(async () => {
  await browser?.close().catch(() => {});
  await Promise.all(proxies.map((p) => p.close()));
  await site?.close();
  hostServer?.close();
  evilServer?.close();
});

/** Open an editor-like host page at `hostName` (127.0.0.1 or localhost) framing a fresh proxy for `path` of the site. */
async function open(hostName: "127.0.0.1" | "localhost", path = "/page", sameSite: "Strict" | "None" = "Strict") {
  const hostOrigin = `http://${hostName}:${port(hostServer)}`;
  const proxy = await startReviewProxy({ target: site.origin + path, hostOrigin, sameSite });
  proxies.push(proxy);
  const name = `h${hostPages.size}`;
  hostPages.set(name, hostHtml(proxy.url, proxy.origin));
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 } }); // a context that a test can open another page in
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`${hostOrigin}/${name}`);
  return { page, proxy, hostOrigin, name };
}

const ready = (page: Page) => page.evaluate(() => (window as any).adapter.ready.then(() => true));
const frameOf = (page: Page) => page.frameLocator("#f");
const lastPick = (page: Page) => page.evaluate(() => (window as any).log.picks.at(-1));
const clicksInPage = (page: Page) =>
  page.frames().find((f) => f !== page.mainFrame())!.evaluate(() => (window as any).clicks as number);

describe.skipIf(!chromium)("picker through the proxy, in chromium", () => {
  for (const [hostName, sameSite] of [["127.0.0.1", "Strict"], ["localhost", "None"]] as const) {
    describe(`editor on ${hostName} (${sameSite} cookie)`, () => {
      it("loads a page that forbids framing and scripts, and the picker reports ready", async () => {
        const { page } = await open(hostName, "/page", sameSite);
        expect(await Promise.race([ready(page), new Promise((r) => setTimeout(() => r("timeout"), 8000))])).toBe(true);
        await expect(frameOf(page).locator("#title").textContent()).resolves.toBe("Balance");
        await page.close();
      }, 30_000);

      it("picks: nearest interactive ancestor by default, exact with Alt, parent/child with arrows; target is built like RadioWright's", async () => {
        const { page } = await open(hostName, "/page", sameSite);
        await ready(page);
        const f = frameOf(page);
        await page.evaluate(() => (window as any).adapter.setCommentMode(true));
        await expect.poll(() => f.locator("#label").hover().then(() => true)).toBe(true);

        // default: the span inside the button picks the button
        await f.locator("#label").click();
        await expect.poll(() => lastPick(page)).toMatchObject({ tag: "button", selector: "#buy", text: "Pay now", url: `${site.origin}/page`, title: "Shop" });
        expect(await clicksInPage(page)).toBe(0); // comment mode swallowed the click: the page never saw it
        const t = await lastPick(page);
        const bb = (await f.locator("#buy").boundingBox())!;
        const fb = (await page.locator("#f").boundingBox())!;
        expect(Math.abs(t.box.x - (bb.x - fb.x))).toBeLessThanOrEqual(1);
        expect(Math.abs(t.box.y - (bb.y - fb.y))).toBeLessThanOrEqual(1);
        expect(t.box.w).toBeGreaterThan(20);
        expect(t.vw).toBe(900);
        expect(t.vh).toBe(600);

        // Alt: exactly the element under the pointer
        await f.locator("#label").click({ modifiers: ["Alt"] });
        await expect.poll(() => lastPick(page)).toMatchObject({ tag: "span", selector: "#label", text: "Pay now" });

        // a plain element gets a short structural selector that matches only it
        await f.locator("li").nth(1).click();
        await expect.poll(() => lastPick(page)).toMatchObject({ tag: "li", selector: "li:nth-of-type(2)", text: "Beta" });
        await f.locator(".deep").click();
        await expect.poll(() => lastPick(page).then((p) => p.tag + " " + p.text)).toBe("div no id here");
        const deep = await lastPick(page);
        expect(deep.selector).toBe("div > div > div");
        expect(await f.locator("body").evaluate((b, sel) => b.ownerDocument.querySelectorAll(sel).length, deep.selector)).toBe(1); // in the page: a locator also looks into the picker's own

        // arrows: hover li, ArrowUp moves the outline to the ul, click picks the ul; ArrowDown goes back
        await f.locator("li").nth(2).hover();
        await page.evaluate(() => (document.getElementById("f") as HTMLIFrameElement).contentWindow!.focus());
        await page.keyboard.press("ArrowUp");
        await f.locator("li").nth(2).click({ position: { x: 3, y: 3 } }); // click keeps what the arrows chose
        await expect.poll(() => lastPick(page)).toMatchObject({ tag: "ul" });
        await f.locator("li").first().hover(); // a new element resets the levels
        await f.locator("li").nth(2).hover();
        await page.keyboard.press("ArrowUp");
        await page.keyboard.press("ArrowDown");
        await f.locator("li").nth(2).click({ position: { x: 3, y: 3 } });
        await expect.poll(() => lastPick(page)).toMatchObject({ tag: "li", text: "Gamma" });

        // mode off: clicks reach the page again and no pick is sent
        const picks = await page.evaluate(() => (window as any).log.picks.length);
        await page.evaluate(() => (window as any).adapter.setCommentMode(false));
        await f.locator("#label").click();
        expect(await clicksInPage(page)).toBe(1);
        expect(await page.evaluate(() => (window as any).log.picks.length)).toBe(picks);
        await page.close();
      }, 60_000);

      it("has the host's words on its pins, sent before the page was ready or after", async () => {
        const { page } = await open(hostName, "/page", sameSite);
        const words = (pin: string) => ({ smaller: "S", larger: "L", wholeImage: "I", wholeGraphic: "G", wholeVideo: "V", pin });
        // Given before the page says it is ready: replayed to it.
        await page.evaluate((w) => (window as any).adapter.setLabels(w), words("Kommentar {n}"));
        await ready(page);
        const f = frameOf(page);
        const buy = { tag: "button", selector: "#buy", text: "Pay now", box: { x: 0, y: 0, w: 1, h: 1 }, vw: 900, vh: 600 };
        await page.evaluate((t) => (window as any).adapter.setPins([{ id: "cmt-aaaaaa", n: 7, target: t }]), buy);
        await expect.poll(() => f.locator("inplan-pins .pin").count()).toBe(1);
        expect(await f.locator("inplan-pins .pin").first().getAttribute("aria-label")).toBe("Kommentar 7");
        // Given later: the pin already drawn has them at once.
        await page.evaluate((w) => (window as any).adapter.setLabels(w), words("Commentaire {n}"));
        await expect.poll(() => f.locator("inplan-pins .pin").first().getAttribute("aria-label")).toBe("Commentaire 7");
      }, 30_000);

      it("draws pins and reports selector / text / none states; a pin click and focus work", async () => {
        const { page } = await open(hostName, "/page", sameSite);
        await ready(page);
        const f = frameOf(page);
        const buy = { tag: "button", selector: "#buy", text: "Pay now", box: { x: 0, y: 0, w: 1, h: 1 }, vw: 900, vh: 600 };
        const moved = { tag: "h1", selector: "#was-renamed", text: "Balance", box: { x: 0, y: 0, w: 1, h: 1 }, vw: 900, vh: 600 };
        const gone = { tag: "p", selector: "#gone", text: "Never on this page", box: { x: 0, y: 0, w: 1, h: 1 }, vw: 900, vh: 600 };
        await page.evaluate((t) => (window as any).adapter.setPins([
          { id: "cmt-aaaaaa", n: 1, target: t.buy },
          { id: "cmt-bbbbbb", n: 2, target: t.moved },
          { id: "cmt-cccccc", n: 3, target: t.gone },
        ]), { buy, moved, gone });
        await expect.poll(() => page.evaluate(() => (window as any).log.states.at(-1))).toEqual({ "cmt-aaaaaa": "selector", "cmt-bbbbbb": "text", "cmt-cccccc": "none" });
        // only found elements get a badge
        await expect.poll(() => f.locator("inplan-pins .pin").count()).toBe(2);
        expect(await f.locator("inplan-pins .pin").allTextContents()).toEqual(["1", "2"]);
        const pin1 = (await f.locator("inplan-pins .pin").first().boundingBox())!;
        const buyBox = (await f.locator("#buy").boundingBox())!;
        // centred on the element's top-left corner, but 16px from the edges at least, so all of it is there to click
        const at = { x: Math.max(16, buyBox.x), y: Math.max(16, buyBox.y) };
        expect(Math.abs(pin1.x + 12 - at.x)).toBeLessThanOrEqual(2);
        expect(Math.abs(pin1.y + 12 - at.y)).toBeLessThanOrEqual(2);

        await f.locator("inplan-pins .pin").first().click();
        await expect.poll(() => page.evaluate(() => (window as any).log.pins)).toEqual(["cmt-aaaaaa"]);
        expect(await clicksInPage(page)).toBe(0); // the pin is the editor's, not the page's

        // active pin is marked; the page changing (the element goes away) is reported
        await page.evaluate((t) => (window as any).adapter.setPins([{ id: "cmt-aaaaaa", n: 1, target: t.buy, active: true }]), { buy });
        await expect.poll(() => f.locator("inplan-pins .pin.active").count()).toBe(1);
        await f.locator("#buy").evaluate((el) => el.remove());
        await expect.poll(() => page.evaluate(() => (window as any).log.states.at(-1))).toEqual({ "cmt-aaaaaa": "none" });

        // focus scrolls the element into view
        await f.locator("body").evaluate((b) => { const d = document.createElement("div"); d.style.height = "3000px"; d.id = "spacer"; b.appendChild(d); const p = document.createElement("p"); p.id = "far"; p.textContent = "far away"; b.appendChild(p); });
        const far = { tag: "p", selector: "#far", text: "far away", box: { x: 0, y: 0, w: 1, h: 1 }, vw: 900, vh: 600 };
        await page.evaluate((t) => (window as any).adapter.setPins([{ id: "cmt-dddddd", n: 1, target: t.far }]), { far });
        await expect.poll(() => page.evaluate(() => (window as any).log.states.at(-1))).toEqual({ "cmt-dddddd": "selector" });
        await page.evaluate(() => (window as any).adapter.focus("cmt-dddddd"));
        await expect.poll(() => f.locator("#far").evaluate((el) => el.getBoundingClientRect().top < 600 && el.getBoundingClientRect().top > 0)).toBe(true);
        await page.close();
      }, 60_000);
    });
  }

  it("a nonce-based strict-dynamic CSP still lets the picker run", async () => {
    const { page } = await open("127.0.0.1", "/nonce");
    expect(await Promise.race([ready(page), new Promise((r) => setTimeout(() => r("timeout"), 8000))])).toBe(true);
    await page.close();
  }, 30_000);

  it("ignores messages from a wrong origin, and does not talk to a wrong parent", async () => {
    const { page, proxy, name } = await open("127.0.0.1", "/page", "None"); // None: so that the other site can load it at all
    await ready(page);
    // The same proxy page framed by another origin (an attacker page that got hold of the URL): it must not
    // be able to switch comment mode on, and must not hear anything from the picker.
    const evilOrigin = `http://localhost:${port(evilServer)}`;
    hostPages.set("evil", `<!doctype html><body><iframe id="f" src="${proxy.origin}/page" style="width:900px;height:600px;border:0"></iframe>
      <script>window.heard = []; window.addEventListener('message', function (e) { window.heard.push(e.data); });
      function send(msg) { document.getElementById('f').contentWindow.postMessage(Object.assign({ rw: 'comment' }, msg), '*'); }</script>`);
    // the token cookie is per browser context and the legitimate page already got it
    const evil = await page.context().newPage();
    await evil.goto(`${evilOrigin}/evil`);
    await evil.waitForTimeout(1500);
    await evil.evaluate(() => { (window as any).send({ op: "mode", on: true }); (window as any).send({ op: "pins", pins: [{ id: "x", n: 1, target: { tag: "h1", selector: "#title", text: "", box: { x: 0, y: 0, w: 1, h: 1 }, vw: 1, vh: 1 } }] }); });
    await evil.waitForTimeout(500);
    const inner = evil.frames().find((f) => f !== evil.mainFrame())!;
    // the page behind the evil parent: click it; the picker would swallow the click if it believed the mode message
    await inner.locator("#title").click();
    expect(await inner.evaluate(() => (window as any).clicks)).toBe(1);
    expect(await inner.locator("inplan-pins .pin").count()).toBe(0); // pins message ignored too
    expect(await evil.evaluate(() => (window as any).heard)).toEqual([]); // nothing was posted to the wrong parent
    await evil.close();

    // and the legitimate host's picker is unaffected by all that
    expect(await page.evaluate(() => (window as any).log.picks.length)).toBe(0);
    await page.evaluate(() => (window as any).adapter.setCommentMode(true));
    await frameOf(page).locator("#title").click();
    await expect.poll(() => lastPick(page)).toMatchObject({ tag: "h1", selector: "#title" });
    void name;
    await page.close();
  }, 60_000);

  it("SameSite=Strict is not enough when the editor is on another site: the page is refused (403) and the editor is told; None works", async () => {
    const { page } = await open("localhost", "/page", "Strict");
    await expect.poll(() => page.evaluate(() => (window as any).log.errors[0]?.code), { timeout: 8000 }).toBe("forbidden");
    await page.close();
  }, 30_000);

  it("tells the editor when the page cannot be shown, so it can offer 'open without comments'", async () => {
    const dead = await startSite((_q, res) => void res.end("x"));
    const hostOrigin = `http://127.0.0.1:${port(hostServer)}`;
    const proxy = await startReviewProxy({ target: dead.origin + "/", hostOrigin });
    proxies.push(proxy);
    await dead.close();
    hostPages.set("dead", hostHtml(proxy.url, proxy.origin));
    const page = await browser.newPage();
    await page.goto(`${hostOrigin}/dead`);
    await expect.poll(() => page.evaluate(() => (window as any).log.errors[0]?.code), { timeout: 8000 }).toBe("unreachable");
    expect(await page.evaluate(() => (window as any).log.errors[0].message)).toContain(dead.origin);
    await page.close();
  }, 30_000);
});
