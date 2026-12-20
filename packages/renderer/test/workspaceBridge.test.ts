// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, it, vi } from "vitest";
import { HostBridge, HostRequestError, isHostMessage } from "../src/workspace/bridge";

const ORIGIN = "https://host.test";

function setup(timeoutMs = 1000) {
  const posted: Array<{ msg: any; origin: string }> = [];
  const hostWindow = { postMessage: vi.fn((msg: unknown, origin: string) => posted.push({ msg, origin })) };
  const onMessage = vi.fn();
  const bridge = new HostBridge(hostWindow as unknown as Window, ORIGIN, onMessage, timeoutMs);
  return { bridge, hostWindow, posted, onMessage };
}

let current: HostBridge | null = null;
afterEach(() => {
  current?.dispose();
  current = null;
  vi.useRealTimers();
});

describe("HostBridge", () => {
  it("posts to the host window with the host origin as the target", () => {
    const { bridge, posted } = setup();
    current = bridge;
    bridge.post({ type: "inplan:ready", version: 1 });
    expect(posted).toEqual([{ msg: { type: "inplan:ready", version: 1 }, origin: ORIGIN }]);
  });

  it("accepts host messages only from the host origin", () => {
    const { bridge, onMessage } = setup();
    current = bridge;
    const data = { type: "inplan:open", location: { kind: "plan" }, opener: "member" };
    bridge.receive({ origin: "https://evil.test", source: null, data });
    expect(onMessage).not.toHaveBeenCalled();
    bridge.receive({ origin: ORIGIN, source: null, data });
    expect(onMessage).toHaveBeenCalledWith(data);
  });

  it("ignores a message from the right origin but another window", () => {
    const { bridge, onMessage } = setup();
    current = bridge;
    bridge.receive({ origin: ORIGIN, source: {} as Window, data: { type: "inplan:open", location: { kind: "plan" }, opener: "member" } });
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("listens on the window (real MessageEvents) and ignores unknown types", () => {
    const { bridge, onMessage } = setup();
    current = bridge;
    window.dispatchEvent(new MessageEvent("message", { origin: ORIGIN, data: { type: "something-else" } }));
    window.dispatchEvent(new MessageEvent("message", { origin: "https://evil.test", data: { type: "inplan:open", location: { kind: "plan" }, opener: "agent" } }));
    window.dispatchEvent(new MessageEvent("message", { origin: ORIGIN, data: { type: "inplan:open", location: { kind: "plan" }, opener: "agent" } }));
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it("round-trips a request: id out, answer in", async () => {
    const { bridge, posted } = setup();
    current = bridge;
    const p = bridge.request<{ paths: string[] }>({ op: "files.recent" });
    const sent = posted[0]!.msg;
    expect(sent.type).toBe("inplan:request");
    expect(sent.request).toEqual({ op: "files.recent" });
    expect(typeof sent.id).toBe("string");
    // An answer from another origin, or for another id, doesn't settle it.
    bridge.receive({ origin: "https://evil.test", source: null, data: { type: "inplan:answer", id: sent.id, ok: true, value: { paths: ["x"] } } });
    bridge.receive({ origin: ORIGIN, source: null, data: { type: "inplan:answer", id: "nope", ok: true, value: { paths: ["y"] } } });
    bridge.receive({ origin: ORIGIN, source: null, data: { type: "inplan:answer", id: sent.id, ok: true, value: { paths: ["a.md"] } } });
    await expect(p).resolves.toEqual({ paths: ["a.md"] });
  });

  it("gives every request its own id and rejects on a failed answer", async () => {
    const { bridge, posted } = setup();
    current = bridge;
    const a = bridge.request({ op: "file.read", path: "a" });
    const b = bridge.request({ op: "file.read", path: "b" });
    expect(posted[0]!.msg.id).not.toBe(posted[1]!.msg.id);
    bridge.receive({ origin: ORIGIN, source: null, data: { type: "inplan:answer", id: posted[1]!.msg.id, ok: false, error: "missing" } });
    await expect(b).rejects.toMatchObject({ message: "missing", reason: "host" });
    bridge.receive({ origin: ORIGIN, source: null, data: { type: "inplan:answer", id: posted[0]!.msg.id, ok: true, value: { url: "u" } } });
    await expect(a).resolves.toEqual({ url: "u" });
  });

  it("times out a request the host never answers", async () => {
    vi.useFakeTimers();
    const { bridge } = setup(500);
    current = bridge;
    const p = bridge.request({ op: "files.recent" });
    const assertion = expect(p).rejects.toBeInstanceOf(HostRequestError);
    vi.advanceTimersByTime(501);
    await assertion;
    await expect(p).rejects.toMatchObject({ reason: "timeout" });
  });

  describe("the pending table", () => {
    const answer = (bridge: HostBridge, id: string, value: unknown = "v") => bridge.receive({ origin: ORIGIN, source: null, data: { type: "inplan:answer", id, ok: true, value } });

    it("drops a request on timeout: a late answer is ignored, resolves nothing, and throws nothing", async () => {
      vi.useFakeTimers();
      const { bridge, posted } = setup(500);
      current = bridge;
      const p = bridge.request({ op: "files.recent" });
      const rejected = expect(p).rejects.toMatchObject({ reason: "timeout" });
      vi.advanceTimersByTime(501);
      await rejected;
      expect(vi.getTimerCount()).toBe(0);
      const late = vi.fn();
      void p.then(late, () => {});
      expect(() => answer(bridge, posted[0]!.msg.id)).not.toThrow(); // the entry is gone
      await Promise.resolve();
      expect(late).not.toHaveBeenCalled();
      // The pending table doesn't keep a stale id: a fresh request is unaffected by the old one's late answer.
      const next = bridge.request({ op: "files.recent" });
      answer(bridge, posted[0]!.msg.id, "stale");
      answer(bridge, posted[1]!.msg.id, "fresh");
      await expect(next).resolves.toBe("fresh");
    });

    it("clears the timer when the request is answered, so no rejection fires afterwards", async () => {
      vi.useFakeTimers();
      const { bridge, posted } = setup(500);
      current = bridge;
      const p = bridge.request({ op: "files.recent" });
      expect(vi.getTimerCount()).toBe(1);
      answer(bridge, posted[0]!.msg.id);
      await expect(p).resolves.toBe("v");
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(10_000);
      await expect(p).resolves.toBe("v"); // still the answer: the timeout never rejected it
    });

    it("clears the timer of a request the host refused", async () => {
      vi.useFakeTimers();
      const { bridge, posted } = setup(500);
      current = bridge;
      const p = bridge.request({ op: "file.delete", path: "a" });
      bridge.receive({ origin: ORIGIN, source: null, data: { type: "inplan:answer", id: posted[0]!.msg.id, ok: false, error: "no" } });
      await expect(p).rejects.toMatchObject({ reason: "host", message: "no" });
      expect(vi.getTimerCount()).toBe(0);
    });

    it("settles a request only once: a second answer to the same id changes nothing", async () => {
      const { bridge, posted } = setup();
      current = bridge;
      const p = bridge.request({ op: "files.recent" });
      answer(bridge, posted[0]!.msg.id, "first");
      answer(bridge, posted[0]!.msg.id, "second");
      await expect(p).resolves.toBe("first");
    });

    it("ignores an answer with no usable id", () => {
      const { bridge } = setup();
      current = bridge;
      void bridge.request({ op: "files.recent" }).catch(() => {});
      for (const id of [undefined, null, 5, {}, ""]) {
        expect(() => bridge.receive({ origin: ORIGIN, source: null, data: { type: "inplan:answer", id, ok: true } })).not.toThrow();
      }
    });
  });

  describe("a host window that has gone away", () => {
    it("post() swallows the error, and a request still times out instead of leaking", async () => {
      vi.useFakeTimers();
      const hostWindow = { postMessage: vi.fn(() => { throw new Error("The window is closed."); }) };
      const bridge = new HostBridge(hostWindow, ORIGIN, vi.fn(), 500);
      current = bridge;
      expect(() => bridge.post({ type: "inplan:ready", version: 1 })).not.toThrow();
      const p = bridge.request({ op: "files.recent" });
      expect(hostWindow.postMessage).toHaveBeenCalledTimes(2); // both attempted
      const rejected = expect(p).rejects.toMatchObject({ reason: "timeout" });
      vi.advanceTimersByTime(501);
      await rejected;
      expect(vi.getTimerCount()).toBe(0);
    });

    it("does not post once disposed, and refuses new requests", async () => {
      const { bridge, hostWindow } = setup();
      bridge.dispose();
      bridge.post({ type: "inplan:ready", version: 1 });
      expect(hostWindow.postMessage).not.toHaveBeenCalled();
      await expect(bridge.request({ op: "files.recent" })).rejects.toMatchObject({ reason: "closed" });
      bridge.dispose(); // twice is fine
    });

    it("clears every pending timer on dispose", async () => {
      vi.useFakeTimers();
      const { bridge } = setup(500);
      const pending = [bridge.request({ op: "files.recent" }), bridge.request({ op: "files.recent" })];
      const settled = pending.map((p) => expect(p).rejects.toMatchObject({ reason: "closed" }));
      expect(vi.getTimerCount()).toBe(2);
      bridge.dispose();
      await Promise.all(settled);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("rejects pending requests and stops listening when disposed", async () => {
    const { bridge, onMessage } = setup();
    const p = bridge.request({ op: "files.recent" });
    bridge.dispose();
    await expect(p).rejects.toMatchObject({ reason: "closed" });
    window.dispatchEvent(new MessageEvent("message", { origin: ORIGIN, data: { type: "inplan:open", location: { kind: "plan" }, opener: "agent" } }));
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("recognises host message shapes", () => {
    expect(isHostMessage({ type: "inplan:answer", id: "1", ok: true })).toBe(true);
    expect(isHostMessage({ type: "inplan:tabs" })).toBe(false);
    expect(isHostMessage(null)).toBe(false);
    expect(isHostMessage("inplan:open")).toBe(false);
  });
});
