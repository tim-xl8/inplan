// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A page adapter connects the review view to the page being reviewed. The view only knows this
// interface: turn picking on, show pins, scroll to a comment, and hear about picks, pin clicks and
// which comments found their element. The RadioWright adapter talks to the RadioWright viewer in an
// iframe over postMessage; a direct adapter for same-origin pages and files is the desktop's.

import type { WebTarget } from "@inplan/core";
import { createPageEditor, type PageEditor } from "./pageEditor";
import type { FoundBy, PagePin } from "./pins";

export interface PageAdapter {
  setCommentMode(on: boolean): void;
  setPins(pins: PagePin[]): void;
  focus(id: string): void;
  onPick(cb: (t: WebTarget) => void): () => void;
  onCancel?(cb: () => void): () => void;
  onPinClick(cb: (id: string) => void): () => void;
  onStates(cb: (states: Record<string, FoundBy>) => void): () => void;
  /** The page could not be shown (the desktop proxy's error page reports this). Optional: a viewer that cannot fail has none. */
  onError?(cb: (e: PageError) => void): () => void;
  /** Typing on the page. Optional: an adapter without it has comments only. */
  editor?: PageEditor;
  /** Settles once the page can take commands. */
  ready: Promise<void>;
  destroy(): void;
}

export interface PageError {
  code: string;
  message: string;
}

const isFoundBy = (v: unknown): v is FoundBy => v === "selector" || v === "text" || v === "none";

/** `frame` shows the RadioWright viewer at `viewerOrigin`. Only that window and origin are listened to. */
export function createRadioWrightAdapter(frame: HTMLIFrameElement, viewerOrigin: string): PageAdapter {
  const picks = new Set<(t: WebTarget) => void>();
  const cancels = new Set<() => void>();
  const clicks = new Set<(id: string) => void>();
  const states = new Set<(s: Record<string, FoundBy>) => void>();
  const errors = new Set<(e: PageError) => void>();
  let isReady = false;
  let resolveReady!: () => void;
  const ready = new Promise<void>((r) => (resolveReady = r));
  // What the page should show once it is listening: the latest of each, replayed on `ready`.
  let mode = false;
  let pins: PagePin[] = [];

  const send = (msg: Record<string, unknown>) => frame.contentWindow?.postMessage({ rw: "comment", ...msg }, viewerOrigin);
  const typing = createPageEditor(send);

  const onMessage = (e: MessageEvent) => {
    if (e.source !== frame.contentWindow || e.origin !== viewerOrigin) return;
    const m = e.data as { rw?: string; op?: string; target?: WebTarget; id?: string; states?: Record<string, unknown>; code?: unknown; message?: unknown } | null;
    if (!m || m.rw !== "comment" || typing.receive(m as Record<string, unknown>)) return;
    if (m.op === "ready") {
      isReady = true;
      send({ op: "mode", on: mode });
      send({ op: "pins", pins });
      resolveReady();
    } else if (m.op === "pick" && m.target) picks.forEach((cb) => cb(m.target!));
    else if (m.op === "cancel") cancels.forEach((cb) => cb());
    else if (m.op === "pin" && typeof m.id === "string") clicks.forEach((cb) => cb(m.id!));
    else if (m.op === "error") {
      const err = { code: typeof m.code === "string" ? m.code : "error", message: typeof m.message === "string" ? m.message.slice(0, 500) : "The page could not be shown." };
      errors.forEach((cb) => cb(err));
    } else if (m.op === "states" && m.states) {
      const clean: Record<string, FoundBy> = {};
      for (const [id, v] of Object.entries(m.states)) if (isFoundBy(v)) clean[id] = v;
      states.forEach((cb) => cb(clean));
    }
  };
  window.addEventListener("message", onMessage);

  const sub = <T>(set: Set<T>, cb: T) => {
    set.add(cb);
    return () => void set.delete(cb);
  };
  return {
    setCommentMode(on) {
      mode = on;
      if (isReady) send({ op: "mode", on });
    },
    setPins(next) {
      pins = next;
      if (isReady) send({ op: "pins", pins });
    },
    focus: (id) => send({ op: "focus", id }),
    editor: typing.editor,
    onPick: (cb) => sub(picks, cb),
    onCancel: (cb) => sub(cancels, cb),
    onPinClick: (cb) => sub(clicks, cb),
    onStates: (cb) => sub(states, cb),
    onError: (cb) => sub(errors, cb),
    ready,
    destroy: () => window.removeEventListener("message", onMessage),
  };
}
