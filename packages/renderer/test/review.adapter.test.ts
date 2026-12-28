// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { WebTarget } from "@inplan/core";
import { describe, expect, it, vi } from "vitest";
import { createRadioWrightAdapter } from "../src/review/adapter";

const ORIGIN = "http://localhost:6181";
const target: WebTarget = { tag: "p", selector: "p", text: "hi", box: { x: 0, y: 0, w: 1, h: 1 }, vw: 1, vh: 1 };

function setup() {
  const win = { postMessage: vi.fn() };
  const frame = { contentWindow: win } as unknown as HTMLIFrameElement;
  const adapter = createRadioWrightAdapter(frame, ORIGIN);
  const from = (data: unknown, o = ORIGIN, source: unknown = win) => window.dispatchEvent(new MessageEvent("message", { data, origin: o, source: source as MessageEventSource }));
  return { win, adapter, from };
}

describe("RadioWright adapter", () => {
  it("replays the latest mode and pins once the page says it is ready, addressed to the viewer's origin", async () => {
    const { win, adapter, from } = setup();
    adapter.setCommentMode(true);
    adapter.setPins([{ id: "cmt-aaaaaa", n: 1, target }]);
    expect(win.postMessage).not.toHaveBeenCalled(); // not listening yet
    from({ rw: "comment", op: "ready" });
    await adapter.ready;
    expect(win.postMessage).toHaveBeenCalledWith({ rw: "comment", op: "mode", on: true }, ORIGIN);
    expect(win.postMessage).toHaveBeenCalledWith({ rw: "comment", op: "pins", pins: [{ id: "cmt-aaaaaa", n: 1, target }] }, ORIGIN);
    win.postMessage.mockClear();
    adapter.setCommentMode(false);
    expect(win.postMessage).toHaveBeenCalledWith({ rw: "comment", op: "mode", on: false }, ORIGIN);
  });

  it("reports picks, pin clicks and found-by states, dropping unknown state values", () => {
    const { adapter, from } = setup();
    const pick = vi.fn(), pin = vi.fn(), states = vi.fn();
    adapter.onPick(pick);
    adapter.onPinClick(pin);
    adapter.onStates(states);
    from({ rw: "comment", op: "pick", target });
    from({ rw: "comment", op: "pin", id: "cmt-aaaaaa" });
    from({ rw: "comment", op: "states", states: { a: "selector", b: "none", c: "text", d: "bogus" } });
    expect(pick).toHaveBeenCalledWith(target, undefined);
    expect(pin).toHaveBeenCalledWith("cmt-aaaaaa");
    expect(states).toHaveBeenCalledWith({ a: "selector", b: "none", c: "text" });
  });

  it("reports the pictures the page sends, and only those that are pictures", () => {
    const { adapter, from } = setup();
    const pick = vi.fn(), thumbs = vi.fn();
    adapter.onPick(pick);
    adapter.onThumbs!(thumbs);
    from({ rw: "comment", op: "pick", target, thumb: "data:image/png;base64,AAAA" });
    from({ rw: "comment", op: "pick", target, thumb: "data:image/svg+xml,<svg/>" });
    expect(pick.mock.calls).toEqual([[target, "data:image/png;base64,AAAA"], [target, undefined]]);
    from({ rw: "comment", op: "thumbs", thumbs: { a: "data:image/png;base64,AAAA", b: "https://evil.example/x.png" } });
    expect(thumbs).toHaveBeenCalledWith({ a: "data:image/png;base64,AAAA" });
  });

  it("ignores messages from another origin, another window, or without the marker", () => {
    const { adapter, from } = setup();
    const pick = vi.fn();
    adapter.onPick(pick);
    from({ rw: "comment", op: "pick", target }, "http://evil.example");
    from({ rw: "comment", op: "pick", target }, ORIGIN, { postMessage: vi.fn() });
    from({ op: "pick", target });
    from(null);
    expect(pick).not.toHaveBeenCalled();
  });

  it("reports cancellation only from the current frame and origin", () => {
    const { adapter, from } = setup();
    const cancel = vi.fn();
    const off = adapter.onCancel!(cancel);
    from({ rw: "comment", op: "cancel" }, "https://other.test");
    from({ rw: "comment", op: "cancel" }, ORIGIN, {});
    expect(cancel).not.toHaveBeenCalled();
    from({ rw: "comment", op: "cancel" });
    off();
    from({ rw: "comment", op: "cancel" });
    expect(cancel).toHaveBeenCalledTimes(1);
    adapter.destroy();
  });

  it("stops listening after destroy, and an unsubscribed callback is not called", () => {
    const { adapter, from } = setup();
    const a = vi.fn(), b = vi.fn();
    const off = adapter.onPick(a);
    adapter.onPick(b);
    off();
    from({ rw: "comment", op: "pick", target });
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
    adapter.destroy();
    from({ rw: "comment", op: "pick", target });
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("reports a page error (the desktop proxy's error page) from the viewer origin only", () => {
    const { adapter, from } = setup();
    const err = vi.fn();
    adapter.onError!(err);
    from({ rw: "comment", op: "error", code: "unreachable", message: "Could not reach http://x." });
    from({ rw: "comment", op: "error", code: "x", message: "spoofed" }, "http://evil.test");
    expect(err).toHaveBeenCalledTimes(1);
    expect(err).toHaveBeenCalledWith({ code: "unreachable", message: "Could not reach http://x." });
  });

  it("gives the page editor its messages, from the viewer only, and keeps them from the rest", async () => {
    const { win, adapter, from } = setup();
    const can = vi.fn(), open = vi.fn(), pick = vi.fn(), pin = vi.fn();
    adapter.editor!.onCan(can);
    adapter.editor!.onOpen(open);
    adapter.onPick(pick);
    adapter.onPinClick(pin);
    from({ rw: "comment", op: "ready", can: ["edit"] }, "http://evil.example");
    from({ rw: "comment", op: "ready", can: ["edit"] }, ORIGIN, { postMessage: vi.fn() });
    expect(can.mock.calls).toEqual([[false]]);
    from({ rw: "comment", op: "ready", can: ["edit"] });
    await adapter.ready; // the adapter's own part of the same message
    expect(can).toHaveBeenLastCalledWith(true);
    from({ rw: "comment", op: "edit-open", target, html: "hi", id: "x" });
    expect(open).toHaveBeenCalledWith({ target, html: "hi" });
    expect(pick).not.toHaveBeenCalled();
    expect(pin).not.toHaveBeenCalled();
    adapter.editor!.write("ho");
    expect(win.postMessage).toHaveBeenLastCalledWith({ rw: "comment", op: "edit-html", html: "ho" }, ORIGIN);
    from({ rw: "comment", op: "pick", target });
    expect(pick).toHaveBeenCalledTimes(1);
  });
});
