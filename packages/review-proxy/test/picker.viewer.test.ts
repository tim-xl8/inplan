// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The picker around a page, as RadioWright's viewer uses it, in a real browser: the page is rebuilt in a frame that runs no
// scripts (sandbox="allow-same-origin"), with a child frame in it, scaled to fit, and the picker draws over it from the
// outside. Several of these came with the code from RadioWright (packages/server/test/e2e/comment.test.ts).
// Needs Playwright with chromium, as e2e.test.ts does; skipped when it cannot be loaded.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pickerScript } from "../src/index";

type Page = import("playwright").Page;
type Browser = import("playwright").Browser;
type Target = { f?: string; tag: string; selector: string; text: string; part?: { x: number; y: number; w: number; h: number }; whole?: true; on?: { selector: string; text: string }; at?: number };
type Msg = { op: string; target?: Target; thumb?: string; id?: string; states?: Record<string, string>; thumbs?: Record<string, string> };

let chromium: { launch(o?: object): Promise<Browser> } | null = null;
try {
  chromium = (await import(/* @vite-ignore */ process.env.INPLAN_PLAYWRIGHT ?? "playwright")).chromium;
} catch {
  chromium = null;
}

const CHART = (id: string) => `<svg id="${id}" width="300" height="150" style="display:block"><rect id="${id}-q1" x="20" y="60" width="60" height="80" fill="#cc0000"/><rect id="${id}-q2" x="120" y="20" width="60" height="120" fill="#008080"/></svg>`;
const CHILD = `<body style="margin:0"><div style="height:60px"></div>${CHART("inner")}<div style="height:900px"></div><p id="deep">deep</p></body>`;
const PAGE = `<!doctype html><body style="margin:0;font:16px sans-serif"><h1 id="title" style="margin:0 40px">Account</h1>
<button id="pay" style="margin-left:40px"><span>Pay now</span></button><ul><li>One</li><li>Two</li></ul>
${CHART("chart")}<video id="clip" width="200" height="100" style="display:block"></video>
<iframe id="child" sandbox="allow-same-origin" style="width:400px;height:240px;border:4px solid;padding:6px"></iframe>
<div style="height:2000px"></div><p id="far">far down</p></body>`;

/** A viewer: the stage with the page in it at half as large again, and a field of its own that can hold the keyboard. */
const VIEWER = `<!doctype html><body style="margin:0"><input id="field"><div id="stage" tabindex="-1" style="position:relative;overflow:hidden;width:900px;height:600px;margin:10px">
<iframe id="page" sandbox="allow-same-origin" style="border:0;width:600px;height:400px;transform:scale(1.5);transform-origin:0 0"></iframe>
<div id="layer" style="position:absolute;inset:0;pointer-events:none"></div></div>`;

describe.skipIf(!chromium)("picking around a mirrored page, in chromium", () => {
  let browser: Browser, page: Page;
  beforeAll(async () => { browser = await chromium!.launch(); });
  afterAll(async () => { await browser?.close(); });
  beforeEach(async () => {
    await page?.close();
    page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    await page.setContent(VIEWER);
    await page.addScriptTag({ content: pickerScript({ viewer: true }) });
    await page.evaluate(async ([html, child]) => {
      const w = window as any, C = w.radiowrightComments;
      const frame = document.getElementById("page") as HTMLIFrameElement, stage = document.getElementById("stage")!;
      const filled = (f: HTMLIFrameElement, doc: string) => new Promise((r) => { f.addEventListener("load", r, { once: true }); f.srcdoc = doc; });
      const docs: Record<string, Document> = {};
      w.msgs = [];
      w.reached = 0;
      w.picker = C.createPicker({
        into: document.getElementById("layer"), top: frame, keys: window, still: true,
        view: () => { const f = frame.getBoundingClientRect(), s = stage.getBoundingClientRect(); return { x: f.left - s.left, y: f.top - s.top, k: f.width / frame.offsetWidth, w: s.width, h: s.height }; },
        post: (m: unknown) => w.msgs.push(m), miss: () => w.msgs.push({ op: "miss" }),
        resolve: (ts: any[]) => ts.map((t) => (docs[t.f ?? ""] ? C.resolveTarget(docs[t.f ?? ""], t) : { how: "none", el: null })),
        takeFocus: () => { if (!document.hasFocus() || document.activeElement !== stage) stage.focus({ preventScroll: true }); },
      });
      w.mirror = (doc: Document, key: string) => {
        docs[key] = doc;
        w.picker.attach({ doc, key, nearest: (n: Node | null) => (n && n.nodeType === 1 ? n : n?.parentElement) ?? null });
        doc.addEventListener("click", () => w.reached++); // the viewer's own, which sends a click to the page
      };
      await filled(frame, html!);
      w.mirror(frame.contentDocument, "");
      const inner = frame.contentDocument!.getElementById("child") as HTMLIFrameElement;
      await filled(inner, child!);
      w.mirror(inner.contentDocument, "f1");
    }, [PAGE, CHILD]);
  });

  const top = () => page.frameLocator("#page"), child = () => top().frameLocator("#child");
  const msgs = (op: string): Promise<Msg[]> => page.evaluate((o) => (window as any).msgs.filter((m: Msg) => m.op === o), op);
  const picked = async (): Promise<Msg> => {
    await expect.poll(async () => (await msgs("pick")).length).toBeGreaterThan(0);
    const m = (await msgs("pick")).at(-1)!;
    await page.evaluate(() => { (window as any).msgs = []; (window as any).picker.set(true); });
    return m;
  };
  const picking = (on: boolean) => page.evaluate((v) => (window as any).picker.set(v), on);
  const pins = (list: unknown[]) => page.evaluate((l) => (window as any).picker.pins(l), list);
  const states = async () => (await msgs("states")).at(-1)?.states;
  const target = (selector: string, more: object = {}) => ({ tag: "p", selector, text: "", ...more });
  const outline = () => page.locator("#layer .outline");
  /** The colour at the middle of a small picture. */
  const colour = (src: string) => page.evaluate(async (s) => {
    const i = new Image();
    i.src = s;
    await i.decode();
    const c = document.createElement("canvas"), g = c.getContext("2d")!;
    c.width = c.height = 40;
    g.drawImage(i, 0, 0);
    return [...g.getImageData(20, 20, 1, 1).data].slice(0, 3);
  }, src);

  it("circles a part of a chart, in the page and in a frame of it, with its picture; the page sees nothing", async () => {
    await picking(true);
    for (const [where, id, f] of [[top(), "chart", undefined], [child(), "inner", "f1"]] as const) {
      await where.locator(`#${id}`).evaluate((e) => e.scrollIntoView({ block: "center" }));
      await page.waitForTimeout(100); // the scroll's own events
      const bar = (await where.locator(`#${id}-q2`).boundingBox())!, x = bar.x + bar.width / 2, y = bar.y + bar.height / 2;
      await page.mouse.move(x - 5, y);
      await page.mouse.move(x, y);
      // The circle is where the mouse is, as large on screen as it says, whatever the page's scale.
      await page.locator("#layer .layer > .clip .circle").waitFor();
      const ring = (await page.locator("#layer .layer > .clip .circle").boundingBox())!;
      expect(Math.abs(ring.x + ring.width / 2 - x)).toBeLessThan(1.5);
      expect(Math.abs(ring.y + ring.height / 2 - y)).toBeLessThan(1.5);
      expect(Math.round(ring.width)).toBe(52);
      await page.mouse.click(x, y);
      const m = await picked();
      expect(m.target).toMatchObject({ tag: "svg", selector: `#${id}`, on: { selector: `#${id}-q2` } });
      expect(m.target!.f).toBe(f);
      expect(m.target!.part!.x + m.target!.part!.w / 2).toBeCloseTo(0.5, 1); // the bar is in the middle of the chart
      expect(await colour(m.thumb!)).toEqual([0, 128, 128]);
      // As a comment: a ring on the same place, and its picture.
      await pins([{ id: "cmt-a", n: 1, target: m.target }]);
      await expect.poll(states).toEqual({ "cmt-a": "selector" });
      await expect.poll(async () => (await msgs("thumbs")).length).toBeGreaterThan(0);
      const drawn = (await page.locator("#layer .pins .circle").boundingBox())!;
      expect(Math.abs(drawn.x + drawn.width / 2 - x)).toBeLessThan(1.5);
      expect(Math.abs(drawn.y + drawn.height / 2 - y)).toBeLessThan(1.5);
      await page.evaluate(() => { (window as any).msgs = []; });
    }
    expect(await page.evaluate(() => (window as any).reached)).toBe(0);
    await picking(false);
    await top().locator("#pay").click();
    expect(await page.evaluate(() => (window as any).reached)).toBe(1);
  });

  it("the label over the page picks the whole of it; a video has no moment and no picture, as it does not play here", async () => {
    await picking(true);
    await top().locator("#chart-q1").hover();
    expect(await top().locator("#pay").evaluate((b) => getComputedStyle(b).cursor)).toBe("crosshair");
    await page.getByRole("button", { name: "Whole graphic" }).click();
    expect((await picked()).target).toMatchObject({ selector: "#chart", whole: true });
    const clip = (await top().locator("#clip").boundingBox())!;
    await page.mouse.click(clip.x + 75, clip.y + 75); // on what a browser's own controls would take, as they are off here
    const m = await picked();
    expect(m.target).toMatchObject({ tag: "video", selector: "#clip" });
    expect(m.target!.part).toBeDefined();
    expect(m.target!.at).toBeUndefined();
    expect(m.thumb).toBeUndefined();
  });

  it("the circle's part outside a scrolled frame is not drawn over the page around it", async () => {
    await picking(true);
    await child().locator("body").evaluate(() => window.scrollTo(0, 120));
    const frame = (await top().locator("#child").boundingBox())!;
    const chart = (await child().locator("#inner").boundingBox())!;
    expect(chart.y).toBeLessThan(frame.y);
    await page.mouse.move(chart.x + 60, frame.y + 30);
    await page.mouse.move(chart.x + 64, frame.y + 30);
    const clip = (await page.locator("#layer .layer > .clip").boundingBox())!;
    expect(clip.y).toBeGreaterThanOrEqual(frame.y);
  });

  it("a scroll shows what is under a mouse that did not move, in a frame, in the page around it and in a shadow root", async () => {
    await picking(true);
    const at = (await child().locator("#inner-q2").boundingBox())!;
    const frame = (await top().locator("#child").boundingBox())!;
    await page.mouse.move(at.x + 5, frame.y + 30);
    await page.mouse.move(at.x + 9, frame.y + 30);
    const outlined = async () => { const o = (await outline().boundingBox())!; return [o.x, o.y, o.width].map(Math.round); };
    const boxOf = async (l: import("playwright").Locator) => { const b = (await l.boundingBox())!; return [b.x, b.y, b.width].map(Math.round); };
    // The events a scroll sends are given by hand, without the mouse move a browser may add: from the page around the frame.
    await page.evaluate(() => {
      const doc = (document.getElementById("page") as HTMLIFrameElement).contentDocument!, host = doc.createElement("div");
      host.id = "host";
      host.style.cssText = "position:fixed;inset:0;z-index:9;background:#fff";
      host.attachShadow({ mode: "open" }).innerHTML = '<p id="inside" style="margin:0;height:1000px;width:300px">inside</p>';
      doc.body.append(host);
      doc.dispatchEvent(new Event("scroll"));
    });
    expect(await outlined()).toEqual(await boxOf(top().locator("#inside")).then(([x, y, w]) => [x, y, w]));
    // Within a shadow root: a real scroll of a list in it, and words of the host's own in a slot of it.
    const inRoot = (html: string, light = "") => page.evaluate(([h, l]) => {
      const host = (document.getElementById("page") as HTMLIFrameElement).contentDocument!.getElementById("host")!;
      host.shadowRoot!.innerHTML = h!;
      host.innerHTML = l!;
    }, [html, light]);
    await inRoot('<div id="list" style="height:400px;width:500px;overflow:auto"><p id="one" style="margin:0;height:600px;width:310px">one</p><p id="two" style="margin:0;height:900px;width:320px">two</p></div>');
    await page.mouse.move(at.x + 12, frame.y + 30);
    expect((await outlined())[2]).toBe((await boxOf(top().locator("#one")))[2]);
    await top().locator("#list").evaluate((l) => { l.scrollTop = 600; });
    await expect.poll(async () => (await outlined())[2]).toBe((await boxOf(top().locator("#two")))[2]);
    await inRoot('<div id="own" style="font-size:300px;line-height:400px;width:330px"><slot></slot></div>', "WWWWWWW");
    await page.evaluate(() => (document.getElementById("page") as HTMLIFrameElement).contentDocument!.dispatchEvent(new Event("scroll")));
    expect((await outlined())[2]).toBe((await boxOf(top().locator("#own")))[2]);
    await page.mouse.move(at.x + 5, frame.y + 30);
    await page.evaluate(() => { const doc = (document.getElementById("page") as HTMLIFrameElement).contentDocument!; doc.getElementById("host")!.remove(); doc.dispatchEvent(new Event("scroll")); });
    const body = await boxOf(child().locator("body"));
    expect((await outlined())[2]).toBe(body[2]); // back in the frame
  });

  it("on a page that does not begin at the corner of the view, pins and the label stay in the view and at their places", async () => {
    await page.locator("#page").evaluate((f) => { Object.assign((f as HTMLElement).style, { position: "absolute", left: "200px", top: "60px", transform: "scale(1)" }); });
    await pins([{ id: "a", n: 1, target: { tag: "h1", selector: "#title", text: "Account" } }]);
    await expect.poll(() => page.locator("#layer .pin").count()).toBe(1);
    const middle = async (l: import("playwright").Locator) => { const b = (await l.boundingBox())!; return [b.x + b.width / 2, b.y + b.height / 2]; };
    const title = (await top().locator("#title").boundingBox())!, pin = await middle(page.locator("#layer .pin"));
    expect(Math.abs(pin[0]! - title.x)).toBeLessThan(1.5);
    expect(Math.abs(pin[1]! - title.y)).toBeLessThan(1.5); // at the very top of the page, which is not that of the view
    await top().locator("body").evaluate((b) => { b.style.marginTop = "-130px"; });
    await picking(true);
    const chart = (await top().locator("#chart").boundingBox())!;
    await page.mouse.move(chart.x + 60, chart.y + 60);
    await page.mouse.move(chart.x + 64, chart.y + 60);
    const label = (await page.locator("#layer .whole").boundingBox())!;
    expect(Math.abs(label.y + label.height - chart.y)).toBeLessThan(1.5); // above it: there is room in the view, though not in the page
  });

  it("arrows go to the parent and back, also when something else had the keyboard; Escape says so", async () => {
    await picking(true);
    await page.locator("#field").focus();
    const li = top().locator("li").nth(1);
    await li.hover();
    const small = (await outline().boundingBox())!;
    await page.keyboard.press("ArrowUp");
    expect((await outline().boundingBox())!.height).toBeGreaterThan(small.height);
    await li.click({ position: { x: 3, y: 3 } }); // the same element, so the step up is kept
    expect((await picked()).target!.tag).toBe("ul");
    expect(await page.locator("#field").inputValue()).toBe("");
    await page.keyboard.press("Escape");
    expect(await msgs("cancel")).toHaveLength(1);
  });

  it("pins: side by side on one element, none where it is not found, and a click says which", async () => {
    const pay = { tag: "button", selector: "#pay", text: "Pay now" };
    await pins([{ id: "a", n: 1, target: pay, active: true }, { id: "bad" }, null, { id: "b", n: 2, target: { ...pay, selector: "#gone", text: "Gone" } }, { id: "c", n: 3, target: { ...pay, selector: "#moved" } }]);
    await expect.poll(states).toEqual({ a: "selector", b: "none", c: "text" });
    const pin = page.locator("#layer .pin");
    expect(await pin.allTextContents()).toEqual(["1", "3"]);
    const [a, c] = [(await pin.nth(0).boundingBox())!, (await pin.nth(1).boundingBox())!];
    expect(Math.min(a.width, a.height)).toBeGreaterThanOrEqual(24);
    expect(c.x).toBeGreaterThanOrEqual(a.x + a.width + 4);
    await pin.first().press("Enter");
    expect(await msgs("pin")).toEqual([{ op: "pin", id: "a" }]);
  });

  it("pins at the edges stay inside, and the outline and pins follow when the page is resized", async () => {
    await top().locator("body").evaluate((b) => {
      for (const side of ["left", "right"]) { const e = b.ownerDocument.createElement("p"); e.id = side; e.style.cssText = `position:fixed;top:0;${side}:0;width:5px;height:30px;margin:0`; b.append(e); }
    });
    await pins([{ id: "l", n: 1, target: target("#left") }, { id: "r1", n: 2, target: target("#right") }, { id: "r2", n: 3, target: target("#right") }]);
    await expect.poll(() => page.locator("#layer .pin").count()).toBe(3);
    const stage = (await page.locator("#stage").boundingBox())!;
    for (let i = 0; i < 3; i++) {
      const b = (await page.locator("#layer .pin").nth(i).boundingBox())!;
      expect(b.x >= stage.x && b.y >= stage.y && b.x + b.width <= stage.x + stage.width).toBe(true);
    }
    await picking(true);
    await top().locator("#title").hover();
    await page.mouse.move(stage.x + 5, 3); // off the page: what follows is not the mouse's doing
    await page.locator("#page").evaluate((f) => { (f as HTMLElement).style.transform = "scale(1)"; });
    await expect.poll(async () => {
      const [t, o] = [(await top().locator("#title").boundingBox())!, (await outline().boundingBox())!];
      return Math.max(Math.abs(t.x - o.x), Math.abs(t.width - o.width));
    }).toBeLessThan(2);
  });

  it("goes to a comment, in a frame too, or once its element is there, but not when the comment has gone since", async () => {
    const focus = (id: string) => page.evaluate((i) => (window as any).picker.focus(i), id);
    const scrolled = () => top().locator("body").evaluate(() => window.scrollY);
    await pins([{ id: "deep", n: 1, target: target("#deep", { f: "f1" }) }, { id: "late", n: 2, target: target("#late", { text: "late" }) }]);
    await focus("nobody");
    expect(await scrolled()).toBe(0);
    await focus("deep");
    await expect.poll(() => child().locator("body").evaluate(() => window.scrollY)).toBeGreaterThan(500);
    await top().locator("body").evaluate(() => window.scrollTo(0, 0));
    const add = () => top().locator("body").evaluate((b) => { const p = b.ownerDocument.createElement("p"); p.id = "late"; p.textContent = "late"; b.append(p); });
    await focus("late");
    await pins([]);
    await pins([{ id: "late", n: 2, target: target("#late", { text: "late" }) }]);
    await add();
    await expect.poll(states).toEqual({ late: "selector" });
    await page.waitForTimeout(700);
    expect(await scrolled()).toBe(0);
    await top().locator("#late").evaluate((e) => e.remove());
    await focus("late");
    await add();
    await expect.poll(scrolled).toBeGreaterThan(1000);
    expect(await page.evaluate(() => window.scrollY)).toBe(0); // never the page around it
  });

  it("for another page it starts over", async () => {
    await pins([{ id: "a", n: 1, target: target("#far") }]);
    await expect.poll(states).toEqual({ a: "selector" });
    await picking(true);
    await page.evaluate(() => (window as any).picker.reset());
    expect(await states()).toEqual({});
    expect(await page.evaluate(() => (window as any).picker.active)).toBe(false);
    expect(await top().locator("html").evaluate((h) => getComputedStyle(h).cursor)).toBe("auto");
  });
});
