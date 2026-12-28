// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The picker on an image, a graphic or a video of the page: a click is on the circled part, the label on it is the
// whole. Drawing and geometry need a browser; here the boxes are given and the pictures fail, as for another origin.

import { beforeEach, describe, expect, it } from "vitest";
// The script as text (Vite): it is served as is, so it is no module.
import picker from "../src/picker.js?raw";

const SOURCE = (picker as string).replace("__INPLAN_PICKER_CFG__", JSON.stringify({ hostOrigin: "https://portal.test", targetOrigin: "" }));
const HOST = "https://portal.test";
type Msg = { op: string; target?: Record<string, unknown> & { part?: { x: number; y: number; w: number; h: number } }; thumb?: string; states?: unknown };

let sent: Msg[] = [];
const taken = new WeakSet<Msg>();
let boxes: Array<[string, number, number, number, number]> = [];
let listen: undefined | ((e: { source: unknown; origin: string; data: unknown }) => void);
const parent = { postMessage: (m: Msg) => sent.push(m) };

/** Give an element its box, as a browser that lays it out would. */
function put(sel: string, x: number, y: number, w: number, h: number): void {
  const el = document.querySelector(sel) as HTMLElement, box = { left: x, top: y, right: x + w, bottom: y + h, width: w, height: h, x, y } as DOMRect;
  el.style.display = "block";
  el.getBoundingClientRect = () => box;
  el.getClientRects = () => [box] as unknown as DOMRectList;
}

/** A page with `html`, each selector in `at` with its box [selector, x, y, w, h], the first that has a point on top. */
function page(html: string, at: typeof boxes): void {
  if (listen) host({ op: "mode", on: false }); // the last test's picker, which would take this one's events
  sent = [];
  boxes = at;
  document.documentElement.querySelector("inplan-pins")?.remove();
  document.head.innerHTML = "<style>* { overflow-x: visible; overflow-y: visible }</style>"; // the default a browser has
  document.body.innerHTML = html;
  for (const [sel, ...box] of at) put(sel, ...box);
  document.elementsFromPoint = (x, y) => boxes.filter(([, l, t, w, h]) => x >= l && y >= t && x <= l + w && y <= t + h).map(([sel]) => document.querySelector(sel)!);
  const win = window as unknown as Record<string, unknown>;
  delete win.__inplanPicker;
  Object.defineProperty(window, "parent", { value: parent, configurable: true });
  const add = window.addEventListener.bind(window);
  window.addEventListener = ((name: string, fn: never, o: never) => (name === "message" ? void (listen = fn) : add(name as never, fn, o))) as typeof window.addEventListener;
  // eslint-disable-next-line no-new-func
  new Function(SOURCE)();
  window.addEventListener = add;
}
const host = (data: Record<string, unknown>) => listen!({ source: parent, origin: HOST, data: { rw: "comment", ...data } });
const event = (type: string, sel: string, x: number, y: number, more = {}) =>
  document.querySelector(sel)!.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, ...more }));
const key = (k: string) => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
const label = () => document.querySelector("inplan-pins")!.shadowRoot!.querySelector(".whole") as HTMLElement;
const button = (i: number) => label().querySelectorAll("button")[i] as HTMLButtonElement;
/** The next pick, once its picture is made or has failed; undefined when none comes. */
const picked = async () => {
  for (let i = 0; i < 40 && !sent.some((m) => m.op === "pick" && !taken.has(m)); i++) await new Promise((r) => setTimeout(r, 5));
  const m = sent.filter((x) => x.op === "pick").at(-1);
  if (!m || taken.has(m)) return undefined;
  taken.add(m);
  return m.target;
};

describe("commenting on an image, a graphic or a video of a page", () => {
  beforeEach(() => localStorage.clear());

  it("a click is on the circled part, in fractions of the element; the label is the whole of it", async () => {
    page('<p id="p">Text</p><img id="photo">', [["#photo", 100, 100, 400, 200], ["#p", 0, 0, 600, 20]]);
    host({ op: "mode", on: true });
    event("mousemove", "#photo", 200, 150);
    expect(label().hidden).toBe(false);
    expect(button(0).textContent).toBe("Whole image");
    event("click", "#photo", 200, 150);
    // 52px across, its middle a quarter in each way.
    expect(await picked()).toMatchObject({ tag: "img", selector: "#photo", part: { x: 0.185, y: 0.12, w: 0.13, h: 0.26 } });
    expect(sent.at(-1)!.thumb).toBeUndefined(); // no picture could be made: the pick goes out all the same
    host({ op: "mode", on: true });
    event("mousemove", "#photo", 200, 150);
    button(0).click();
    const whole = await picked();
    expect(whole).toMatchObject({ tag: "img", selector: "#photo" });
    expect(whole).toMatchObject({ whole: true });
    expect([whole!.part, whole!.on, whole!.at]).toEqual([undefined, undefined, undefined]);
    // Text is picked as ever.
    host({ op: "mode", on: true });
    event("mousemove", "#p", 5, 5);
    expect(label().hidden).toBe(true);
    event("click", "#p", 5, 5);
    expect(await picked()).toMatchObject({ tag: "p", selector: "#p", text: "Text" });
  });

  it("the size is set on the label and with [ and ], within limits, and is kept", async () => {
    page('<img id="photo">', [["#photo", 0, 0, 1000, 1000]]);
    host({ op: "mode", on: true });
    event("mousemove", "#photo", 500, 500);
    const width = async () => { event("click", "#photo", 500, 500); const w = (await picked())!.part!.w; host({ op: "mode", on: true }); event("mousemove", "#photo", 500, 500); return Math.round(w * 1000); };
    expect(await width()).toBe(52);
    button(2).click();
    expect(await width()).toBe(76);
    key("[");
    key("[");
    expect(await width()).toBe(36);
    for (let i = 0; i < 12; i++) button(1).click();
    expect(button(1).getAttribute("aria-disabled")).toBe("true");
    expect(await width()).toBe(16);
    expect(localStorage.getItem("inplan-circle")).toBe("16");
  });

  it("names the bar circled in a graphic; Alt picks that bar alone, and the parent is one arrow up", async () => {
    page('<div id="card"><svg id="chart"><rect id="q2"><title>Q2</title></rect></svg></div>', [["#q2", 60, 60, 20, 80], ["#chart", 0, 0, 300, 200], ["#card", 0, 0, 320, 220]]);
    host({ op: "mode", on: true });
    event("mousemove", "#q2", 70, 100);
    expect(button(0).textContent).toBe("Whole graphic");
    event("click", "#q2", 70, 100);
    expect(await picked()).toMatchObject({ tag: "svg", selector: "#chart", on: { selector: "#q2", text: "Q2" } });
    host({ op: "mode", on: true });
    event("mousemove", "#q2", 70, 100, { altKey: true });
    event("click", "#q2", 70, 100, { altKey: true });
    const bar = await picked();
    expect(bar).toMatchObject({ tag: "rect", selector: "#q2" });
    expect(bar!.part).toBeUndefined();
    // Pressed or let go of with the pointer still, or only told by the click.
    document.elementFromPoint = () => document.querySelector("#q2");
    host({ op: "mode", on: true });
    event("mousemove", "#q2", 70, 100);
    key("Alt");
    expect(label().hidden).toBe(true);
    document.body.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", bubbles: true }));
    expect(label().hidden).toBe(false);
    event("click", "#q2", 70, 100, { altKey: true });
    expect(await picked()).toMatchObject({ tag: "rect" });
    host({ op: "mode", on: true });
    event("mousemove", "#q2", 70, 100);
    key("ArrowUp");
    expect(label().hidden).toBe(true);
    event("click", "#q2", 70, 100);
    expect(await picked()).toMatchObject({ tag: "div", selector: "#card" });
  });

  it("keeps the moment of a video, also below a player's empty overlay, but not below its button", async () => {
    page('<video id="clip"></video><div id="veil"></div><button id="play">Play</button>', [["#play", 190, 90, 40, 20], ["#veil", 0, 0, 400, 200], ["#clip", 0, 0, 400, 200]]);
    let time = 12.36;
    Object.defineProperty(document.querySelector("#clip")!, "currentTime", { get: () => time });
    host({ op: "mode", on: true });
    event("mousemove", "#veil", 100, 100);
    event("click", "#veil", 100, 100);
    expect(await picked()).toMatchObject({ tag: "video", selector: "#clip", at: 12.4 });
    time = NaN; // nothing has been loaded
    host({ op: "mode", on: true });
    event("mousemove", "#veil", 100, 100);
    event("click", "#veil", 100, 100);
    expect((await picked())!.at).toBeUndefined();
    host({ op: "mode", on: true });
    event("mousemove", "#play", 200, 100);
    event("click", "#play", 200, 100);
    expect(await picked()).toMatchObject({ tag: "button" });
  });

  it("64 pixels each way is where a part can be circled", async () => {
    for (const [w, h, part] of [[64, 64, true], [63, 64, false], [64, 63, false]] as const) {
      page('<img id="photo">', [["#photo", 0, 0, w, h]]);
      host({ op: "mode", on: true });
      event("mousemove", "#photo", 30, 30);
      expect(label().hidden, `${w} x ${h}`).toBe(!part);
    }
  });

  it("sends the picture with the pick and for the pins, and takes no second click while it is made", async () => {
    const png = "data:image/png;base64,AAAA", proto = HTMLCanvasElement.prototype;
    const { getContext, toDataURL } = proto;
    let made = 0, painted = [0, 0];
    proto.getContext = (() => ({ scale() {}, translate() {}, beginPath() {}, rect() {}, clip() {}, drawImage() {}, getImageData: () => ({ data: painted }) })) as never;
    proto.toDataURL = () => { made++; return png; };
    try {
      let through = 0;
      page('<img id="photo"><video id="clip"></video><canvas id="plot"></canvas>', [["#photo", 0, 0, 400, 200], ["#clip", 0, 300, 400, 200], ["#plot", 0, 600, 400, 200]]);
      const photo = document.querySelector("#photo")!;
      Object.defineProperty(photo, "complete", { configurable: true, get: () => true });
      photo.addEventListener("click", () => through++);
      host({ op: "mode", on: true });
      event("mousemove", "#photo", 200, 100);
      event("click", "#photo", 200, 100);
      event("click", "#photo", 200, 100);
      const target = await picked();
      expect(sent.filter((m) => m.op === "pick")).toHaveLength(1);
      expect(sent.find((m) => m.op === "pick")!.thumb).toBe(png);
      expect(through).toBe(0);
      host({ op: "mode", on: false });
      // The comment made of it: the same picture, not a new one. Every new list of pins is answered.
      const drawn = async (pins: unknown[]) => { sent = []; host({ op: "pins", pins }); await new Promise((r) => setTimeout(r, 60)); return sent.filter((m) => m.op === "thumbs").map((m) => (m as unknown as { thumbs: object }).thumbs); };
      const pin = { id: "cmt-a", n: 1, target };
      expect(await drawn([pin])).toEqual([{ "cmt-a": png }]);
      expect(await drawn([pin])).toEqual([{ "cmt-a": png }]);
      expect(made).toBe(1);
      // Turned off while the picture is made: that pick is dropped, also when picking is on again by then.
      sent = [];
      host({ op: "mode", on: true });
      event("mousemove", "#photo", 200, 100);
      event("click", "#photo", 200, 100);
      host({ op: "mode", on: false });
      host({ op: "mode", on: true });
      expect(await picked()).toBeUndefined();
      host({ op: "mode", on: false });
      // An image that is still loading has its picture when it has come.
      const seen = made;
      let there = false;
      Object.defineProperty(photo, "complete", { configurable: true, get: () => there });
      const late = { id: "cmt-c", n: 3, target: { ...target, part: { x: 0, y: 0, w: 0.5, h: 0.5 } } };
      expect(await drawn([late])).toEqual([]);
      there = true;
      photo.dispatchEvent(new Event("load"));
      await new Promise((r) => setTimeout(r, 80));
      expect(sent.filter((m) => m.op === "thumbs")).toHaveLength(1);
      expect(made).toBe(seen + 1);
      made = 1;
      // Another moment of a video is not on screen; paused on the one of the comment, it has a picture after a reload too.
      const clip = document.querySelector("#clip")!, still = [{ id: "cmt-b", n: 2, target: { ...target, tag: "video", selector: "#clip", at: 5 } }];
      Object.defineProperty(clip, "readyState", { value: 4 });
      Object.defineProperty(clip, "currentTime", { value: 2, writable: true });
      expect(await drawn(still)).toEqual([]);
      expect(made).toBe(1);
      (clip as HTMLVideoElement).currentTime = 5.02;
      sent = [];
      clip.dispatchEvent(new Event("seeked"));
      await new Promise((r) => setTimeout(r, 60));
      expect(sent.filter((m) => m.op === "thumbs")).toHaveLength(1);
      // A canvas the page has not painted yet is tried again.
      const plot = [{ id: "cmt-d", n: 4, target: { ...target, tag: "canvas", selector: "#plot" } }];
      expect(await drawn(plot)).toEqual([]);
      painted = [0, 9];
      expect(await drawn(plot)).toHaveLength(1);
      // The exact element, with Alt, says its name: no picture is made for it.
      const before = made;
      sent = [];
      host({ op: "mode", on: true });
      event("mousemove", "#photo", 200, 100, { altKey: true });
      event("click", "#photo", 200, 100, { altKey: true });
      expect(sent.filter((m) => m.op === "pick")).toHaveLength(1);
      expect(made).toBe(before);
      host({ op: "mode", on: false });
    } finally { Object.assign(proto, { getContext, toDataURL }); }
  });

  it("a graphic that cannot be copied is picked all the same, and the next one too", async () => {
    page('<svg id="chart"></svg>', [["#chart", 0, 0, 300, 200]]);
    document.querySelector("#chart")!.cloneNode = () => { throw new Error("no"); };
    for (let i = 0; i < 2; i++) {
      host({ op: "mode", on: true });
      event("mousemove", "#chart", 50, 50);
      event("click", "#chart", 50, 50);
      expect(await picked()).toMatchObject({ selector: "#chart" });
      host({ op: "mode", on: false });
    }
  });

  it("after a scroll, what is under the pointer now is outlined and picked", async () => {
    page('<img id="one"><img id="two">', [["#one", 0, 0, 200, 200], ["#two", 0, 200, 200, 200]]);
    host({ op: "mode", on: true });
    event("mousemove", "#one", 100, 100);
    document.elementFromPoint = () => document.querySelector("#two");
    boxes = [["#two", 0, 0, 200, 200]];
    put("#two", 0, 40, 200, 200);
    document.dispatchEvent(new Event("scroll"));
    expect(label().style.top).toBe("12px");
    event("click", "#two", 100, 100);
    expect(await picked()).toMatchObject({ selector: "#two", part: { x: 0.37, y: 0.17 } });
  });

  it("a size set on the label leaves the mouse where it is, and the label names what is under it next", () => {
    page('<img id="one"><video id="two"></video>', [["#one", 0, 100, 200, 200], ["#two", 0, 300, 200, 200]]);
    host({ op: "mode", on: true });
    event("mousemove", "#one", 20, 120);
    const pins = document.querySelector("inplan-pins")!, ring = pins.shadowRoot!.querySelector(".circle") as HTMLElement;
    button(2).dispatchEvent(new MouseEvent("mousemove", { bubbles: true, composed: true, clientX: 60, clientY: 80 }));
    button(2).focus();
    button(2).click();
    expect(ring.style.left).toBe("100px"); // shown in the middle of the image
    const asked: number[][] = [];
    document.elementFromPoint = (x, y) => (asked.push([x, y]), pins);
    document.dispatchEvent(new Event("scroll"));
    expect(asked).toEqual([[60, 80]]);
    event("mousemove", "#two", 100, 400);
    expect(button(0).textContent).toBe("Whole video");
  });

  it("the label stands beside the picture, above or below it, and inside only where there is no room", () => {
    for (const [y, h, top] of [[100, 200, 72], [10, 200, 210], [0, window.innerHeight, 0]] as const) {
      page('<img id="photo">', [["#photo", 0, y, 400, h]]);
      host({ op: "mode", on: true });
      event("mousemove", "#photo", 200, y + 100);
      expect(label().style.top).toBe(`${top}px`);
    }
  });

  it("an icon is picked like any element, and Escape in the page stops picking", async () => {
    page('<button id="save"><svg id="icon"></svg></button>', [["#icon", 10, 10, 16, 16], ["#save", 0, 0, 80, 36]]);
    host({ op: "mode", on: true });
    event("mousemove", "#icon", 15, 15);
    expect(label().hidden).toBe(true);
    event("click", "#icon", 15, 15);
    expect(await picked()).toMatchObject({ tag: "button", selector: "#save" });
    key("Escape");
    expect(sent.at(-1)).toMatchObject({ op: "cancel" });
    // Also one that lies on a large picture.
    page('<img id="photo"><svg id="badge"></svg>', [["#badge", 10, 10, 24, 24], ["#photo", 0, 0, 400, 200]]);
    host({ op: "mode", on: true });
    event("mousemove", "#badge", 20, 20);
    event("click", "#badge", 20, 20);
    expect(await picked()).toMatchObject({ tag: "svg", selector: "#badge" });
  });
});
