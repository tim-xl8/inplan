// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The picker on an image, a graphic or a video of the page: a click is on the circled part, the label on it is the
// whole. Drawing and geometry need a browser; here the boxes are given and the pictures fail, as for another origin.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
  if (listen) { // the last test's picker, which would take this one's events, and answer them with its comments' pictures
    host({ op: "mode", on: false });
    host({ op: "pins", pins: [] });
  }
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
// Nothing here waits for a time to pass. The frames the picker asks for are held, and run by settle(); and a turn of the
// event loop runs every promise that is waiting (the picture is made of promises and nothing else), so what has not
// happened by the end of settle() is not going to.
let frames: Array<() => void> = [];
const realFrame = window.requestAnimationFrame;
beforeEach(() => {
  frames = [];
  window.requestAnimationFrame = ((cb: () => void) => frames.push(cb)) as never;
});
afterEach(() => { window.requestAnimationFrame = realFrame; });
async function settle(): Promise<void> {
  for (let round = 0; round < 20; round++) {
    await new Promise<void>((r) => setTimeout(r, 0));
    if (!frames.length) return;
    const now = frames;
    frames = [];
    now.forEach((cb) => cb());
  }
  throw new Error("the picker is still asking for frames after 20 rounds");
}
/** The next pick, once its picture is made or has failed; undefined when none came. */
const picked = async () => {
  await settle();
  const m = sent.filter((x) => x.op === "pick").at(-1);
  if (!m || taken.has(m)) return undefined;
  taken.add(m);
  return m.target;
};
const pickCount = () => sent.filter((m) => m.op === "pick").length;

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

  describe("the picture of what is picked", () => {
    const png = "data:image/png;base64,AAAA", proto = HTMLCanvasElement.prototype;
    const real = { getContext: proto.getContext, toDataURL: proto.toDataURL };
    let made = 0, painted = [0, 0];
    beforeEach(() => {
      made = 0;
      painted = [0, 0];
      proto.getContext = (() => ({ scale() {}, translate() {}, beginPath() {}, rect() {}, clip() {}, drawImage() {}, getImageData: () => ({ data: painted }) })) as never;
      proto.toDataURL = () => { made++; return png; };
    });
    afterEach(() => { Object.assign(proto, real); });

    /** The picture of the pins' list as it is sent: every new list is answered, so one that has none says so. */
    const drawn = async (pins: unknown[]) => { sent = []; host({ op: "pins", pins }); await settle(); return sent.filter((m) => m.op === "thumbs").map((m) => (m as unknown as { thumbs: object }).thumbs); };
    const photo = (loaded = true) => {
      page('<img id="photo"><video id="clip"></video><canvas id="plot"></canvas>', [["#photo", 0, 0, 400, 200], ["#clip", 0, 300, 400, 200], ["#plot", 0, 600, 400, 200]]);
      Object.defineProperty(document.querySelector("#photo")!, "complete", { configurable: true, get: () => loaded });
    };
    const clickPhoto = (more = {}) => { host({ op: "mode", on: true }); event("mousemove", "#photo", 200, 100, more); event("click", "#photo", 200, 100, more); };

    it("goes with the pick, and a second click while it is made is not taken", async () => {
      photo();
      let through = 0;
      document.querySelector("#photo")!.addEventListener("click", () => through++);
      host({ op: "mode", on: true });
      event("mousemove", "#photo", 200, 100);
      event("click", "#photo", 200, 100);
      event("click", "#photo", 200, 100);
      await settle();
      expect(sent.filter((m) => m.op === "pick")).toHaveLength(1);
      expect(sent.find((m) => m.op === "pick")!.thumb).toBe(png);
      expect(through).toBe(0); // nothing reaches the page
    });

    it("is sent for the comment made of the pick, the same one and not a new one, again with every new list", async () => {
      photo();
      clickPhoto();
      const target = await picked();
      host({ op: "mode", on: false });
      const pin = { id: "cmt-a", n: 1, target };
      expect(await drawn([pin])).toEqual([{ "cmt-a": png }]);
      expect(await drawn([pin])).toEqual([{ "cmt-a": png }]);
      expect(made).toBe(1);
    });

    it("is dropped, with its pick, when picking was turned off while it was made, also if it is on again by then", async () => {
      photo();
      clickPhoto();
      host({ op: "mode", on: false });
      host({ op: "mode", on: true });
      await settle();
      expect(pickCount()).toBe(0);
      // The same page picks as ever once asked again.
      event("mousemove", "#photo", 200, 100);
      event("click", "#photo", 200, 100);
      expect(await picked()).toMatchObject({ selector: "#photo" });
      expect(pickCount()).toBe(1);
    });

    it("of an image that is still loading comes when it has", async () => {
      let loaded = false;
      photo();
      Object.defineProperty(document.querySelector("#photo")!, "complete", { configurable: true, get: () => loaded });
      const pin = { id: "cmt-c", n: 3, target: { tag: "img", selector: "#photo", text: "", box: { x: 0, y: 0, w: 400, h: 200 }, vw: 1024, vh: 768, part: { x: 0, y: 0, w: 0.5, h: 0.5 } } };
      expect(await drawn([pin])).toEqual([]);
      expect(made).toBe(0);
      loaded = true;
      sent = [];
      document.querySelector("#photo")!.dispatchEvent(new Event("load"));
      await settle();
      expect(sent.filter((m) => m.op === "thumbs")).toHaveLength(1);
      expect(made).toBe(1);
    });

    describe("of a video", () => {
      const pin = { id: "cmt-b", n: 2, target: { tag: "video", selector: "#clip", text: "", box: { x: 0, y: 300, w: 400, h: 200 }, vw: 1024, vh: 768, part: { x: 0, y: 0, w: 0.5, h: 0.5 }, at: 5 } };
      const clip = () => document.querySelector("#clip") as HTMLVideoElement;
      beforeEach(() => {
        photo();
        Object.defineProperty(clip(), "readyState", { value: 4, configurable: true });
        Object.defineProperty(clip(), "currentTime", { value: 2, writable: true, configurable: true });
      });

      it("is not made at another moment than the comment's", async () => {
        expect(await drawn([pin])).toEqual([]);
        expect(made).toBe(0);
      });

      it("is made when the video is paused on that moment, also after a reload of the page", async () => {
        expect(await drawn([pin])).toEqual([]);
        clip().currentTime = 5.02;
        sent = [];
        clip().dispatchEvent(new Event("seeked"));
        await settle();
        expect(sent.filter((m) => m.op === "thumbs")).toHaveLength(1);
        expect(made).toBe(1);
      });

      it("is not made of one that has not loaded", async () => {
        Object.defineProperty(clip(), "readyState", { value: 1, configurable: true });
        clip().currentTime = 5;
        expect(await drawn([pin])).toEqual([]);
        expect(made).toBe(0);
      });
    });

    it("of a canvas the page has not painted yet is tried again", async () => {
      photo();
      const plot = [{ id: "cmt-d", n: 4, target: { tag: "canvas", selector: "#plot", text: "", box: { x: 0, y: 600, w: 400, h: 200 }, vw: 1024, vh: 768, whole: true } }];
      expect(await drawn(plot)).toEqual([]);
      painted = [0, 9];
      expect(await drawn(plot)).toHaveLength(1);
    });

    it("is not made for the exact element, which Alt picks and says by its name", async () => {
      photo();
      clickPhoto({ altKey: true });
      await settle();
      expect(sent.filter((m) => m.op === "pick")).toHaveLength(1);
      expect(sent.find((m) => m.op === "pick")!.thumb).toBeUndefined();
      expect(made).toBe(0);
    });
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

  describe("the words it draws, which the host sends in the user's language", () => {
    const words = { smaller: "Kleiner ([)", larger: "Größer (])", wholeImage: "Ganzes Bild", wholeGraphic: "Ganze Grafik", wholeVideo: "Ganzes Video", pin: "Kommentar {n}" };
    const pinTarget = { tag: "img", selector: "#photo", text: "", box: { x: 0, y: 0, w: 400, h: 200 }, vw: 1024, vh: 768 };
    const badges = () => [...document.querySelector("inplan-pins")!.shadowRoot!.querySelectorAll<HTMLElement>(".pin")].map((b) => b.getAttribute("aria-label"));
    const named = (i: number) => [button(i).getAttribute("aria-label"), button(i).title];
    const tell = (labels: unknown, origin = HOST, source: unknown = parent) => listen!({ source, origin, data: { rw: "comment", op: "labels", labels } });
    /** The label on the picture, for each kind of picture. */
    async function wholes() {
      const out: string[] = [];
      for (const sel of ["#photo", "#chart", "#clip"]) {
        host({ op: "mode", on: true });
        event("mousemove", sel, 100, sel === "#photo" ? 100 : sel === "#chart" ? 300 : 500);
        out.push(button(0).textContent!);
      }
      return out;
    }
    beforeEach(async () => {
      page('<img id="photo"><svg id="chart"></svg><video id="clip"></video>', [["#photo", 0, 0, 400, 200], ["#chart", 0, 250, 400, 200], ["#clip", 0, 500, 400, 200]]);
      host({ op: "pins", pins: [{ id: "cmt-a", n: 1, target: pinTarget }, { id: "cmt-b", n: 12, target: pinTarget }] });
      await settle();
    });

    it("are English until the host says otherwise", async () => {
      expect(badges()).toEqual(["Comment 1", "Comment 12"]);
      expect(await wholes()).toEqual(["Whole image", "Whole graphic", "Whole video"]);
      expect([named(1), named(2)]).toEqual([["Smaller circle ([)", "Smaller circle ([)"], ["Larger circle (])", "Larger circle (])"]]);
    });

    it("are the host's, in the buttons, on the picture and on the pins, and the pins have them without a new list", async () => {
      tell(words);
      await settle();
      expect(badges()).toEqual(["Kommentar 1", "Kommentar 12"]);
      expect(await wholes()).toEqual(["Ganzes Bild", "Ganze Grafik", "Ganzes Video"]);
      expect([named(1), named(2)]).toEqual([["Kleiner ([)", "Kleiner ([)"], ["Größer (])", "Größer (])"]]);
    });

    it("are changed one by one, and the rest stays as it was", async () => {
      tell(words);
      tell({ wholeVideo: "Video" });
      await settle();
      expect(await wholes()).toEqual(["Ganzes Bild", "Ganze Grafik", "Video"]);
      expect(badges()).toEqual(["Kommentar 1", "Kommentar 12"]);
    });

    it.each([
      ["nothing", undefined],
      ["null", null],
      ["a string", "wholeImage"],
      ["a number", 3],
      ["a list", ["x"]],
    ])("are not changed by %s", async (_, labels) => {
      tell(words);
      tell(labels);
      await settle();
      expect(badges()).toEqual(["Kommentar 1", "Kommentar 12"]);
      expect(await wholes()).toEqual(["Ganzes Bild", "Ganze Grafik", "Ganzes Video"]);
    });

    it.each([
      ["a text that is not a string", { wholeImage: 5 }],
      ["an object", { wholeImage: { toString: () => "x" } }],
      ["a list", { wholeImage: ["x"] }],
      ["null", { wholeImage: null }],
      ["an empty text", { wholeImage: "" }],
      ["a text of spaces", { wholeImage: "   " }],
      ["a text of more than 80 characters", { wholeImage: "x".repeat(81) }],
    ])("keep what they were for %s", async (_, labels) => {
      tell(words);
      tell(labels);
      expect((await wholes())[0]).toBe("Ganzes Bild");
      expect(() => tell({ ...labels, pin: "Kommentar {n}" })).not.toThrow();
    });

    it("take a text of 80 characters", async () => {
      tell({ wholeImage: "x".repeat(80) });
      expect((await wholes())[0]).toBe("x".repeat(80));
    });

    it("keep a pin's words that have no place for the number", async () => {
      tell(words);
      tell({ pin: "Kommentar" });
      await settle();
      expect(badges()).toEqual(["Kommentar 1", "Kommentar 12"]);
    });

    it("put the number in as text, whatever the host's words have in them", async () => {
      tell({ pin: "$& $1 {n} $'" });
      await settle();
      expect(badges()).toEqual(["$& $1 1 $'", "$& $1 12 $'"]);
    });

    it("ignore keys that are not words, an object's own members among them", async () => {
      tell(JSON.parse('{"__proto__":{"wholeImage":"x"},"constructor":"y","toString":"z","wholeAudio":"a","pin":"P {n}"}'));
      await settle();
      expect(await wholes()).toEqual(["Whole image", "Whole graphic", "Whole video"]);
      expect(badges()).toEqual(["P 1", "P 12"]);
      expect(({} as Record<string, unknown>).wholeImage).toBeUndefined();
    });

    it("are taken from the host's window and origin only", async () => {
      tell(words, "https://evil.test");
      tell(words, HOST, { postMessage: () => {} });
      await settle();
      expect(await wholes()).toEqual(["Whole image", "Whole graphic", "Whole video"]);
      expect(badges()).toEqual(["Comment 1", "Comment 12"]);
    });
  });
});
