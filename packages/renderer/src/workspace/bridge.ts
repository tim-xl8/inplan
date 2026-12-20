// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The workspace shell's side of the host bridge (contract.ts): posts ShellMessages to the embedding page, accepts
// HostMessages only from the host origin it was given, and turns HostRequests into promises that the host's
// `inplan:answer` settles (or a timeout rejects).

import type { HostMessage, HostRequest, ShellMessage } from "@inplan/core";

/** How long a request waits for the host's answer before it fails. */
export const REQUEST_TIMEOUT_MS = 30_000;

export class HostRequestError extends Error {
  constructor(
    message: string,
    readonly reason: "host" | "timeout" | "closed",
  ) {
    super(message);
    this.name = "HostRequestError";
  }
}

const HOST_MESSAGE_TYPES = new Set(["inplan:open", "inplan:register-plugin", "inplan:set-access", "inplan:answer"]);

/** Is this message data a HostMessage the shell understands (the shape check; the origin is checked separately)? */
export function isHostMessage(data: unknown): data is HostMessage {
  return !!data && typeof data === "object" && HOST_MESSAGE_TYPES.has((data as { type?: unknown }).type as string);
}

interface Pending {
  resolve(value: unknown): void;
  reject(err: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export class HostBridge {
  private pending = new Map<string, Pending>();
  private seq = 0;
  private readonly prefix = Math.random().toString(36).slice(2, 8);
  private readonly listener = (event: MessageEvent) => this.receive(event);
  private closed = false;

  constructor(
    private readonly hostWindow: Pick<Window, "postMessage">,
    private readonly hostOrigin: string,
    /** Every accepted HostMessage except answers (which settle requests here). */
    private readonly onMessage: (message: Exclude<HostMessage, { type: "inplan:answer" }>) => void,
    private readonly timeoutMs: number = REQUEST_TIMEOUT_MS,
    private readonly self: Pick<Window, "addEventListener" | "removeEventListener"> = window,
  ) {
    self.addEventListener("message", this.listener);
  }

  post(message: ShellMessage): void {
    if (this.closed) return;
    try {
      this.hostWindow.postMessage(message, this.hostOrigin);
    } catch {
      /* the host window went away; nothing to tell it */
    }
  }

  request<T = unknown>(request: HostRequest): Promise<T> {
    if (this.closed) return Promise.reject(new HostRequestError("The workspace was closed.", "closed"));
    const id = `r-${this.prefix}-${++this.seq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HostRequestError(`No answer to ${request.op} in time.`, "timeout"));
      }, this.timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.post({ type: "inplan:request", id, request });
    });
  }

  /** Handle one window message: only from the host origin (and the host window, when the event names its source). */
  receive(event: Pick<MessageEvent, "origin" | "source" | "data">): void {
    if (this.closed || event.origin !== this.hostOrigin) return;
    if (event.source && event.source !== (this.hostWindow as unknown)) return;
    const data = event.data;
    if (!isHostMessage(data)) return;
    if (data.type === "inplan:answer") {
      const pending = typeof data.id === "string" ? this.pending.get(data.id) : undefined;
      if (!pending) return;
      this.pending.delete(data.id);
      clearTimeout(pending.timer);
      if (data.ok) pending.resolve(data.value);
      else pending.reject(new HostRequestError(data.error || "The request failed.", "host"));
      return;
    }
    this.onMessage(data);
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.self.removeEventListener("message", this.listener);
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new HostRequestError("The workspace was closed.", "closed"));
    }
    this.pending.clear();
  }
}
