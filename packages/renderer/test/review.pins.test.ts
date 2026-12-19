// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Comment, ParsedDocument, WebTarget } from "@inplan/core";
import { describe, expect, it } from "vitest";
import { agentSuggestsResolve, filterCounts, pagePins, visibleThreads, webThreads } from "../src/review/pins";

const target = (selector: string): WebTarget => ({ tag: "p", selector, text: selector, box: { x: 0, y: 0, w: 10, h: 10 }, vw: 100, vh: 100 });
const base = { author: "Me <m@x.y>", resolved: false };
const web = (id: string, date: string, extra: Partial<Comment> = {}): Comment => ({ id, anchor: "doc", text: id, date, target: target(`#${id}`), ...base, ...extra });
const doc = (comments: Comment[]): ParsedDocument => ({ body: "<iframe>", comments });

const a = web("cmt-aaaaaa", "2026-12-01T00:00:00Z");
const b = web("cmt-bbbbbb", "2026-12-02T00:00:00Z");
const c = web("cmt-cccccc", "2026-12-03T00:00:00Z", { resolved: true });
const plain: Comment = { id: "cmt-dddddd", anchor: "doc", text: "a note", date: "2026-12-04T00:00:00Z", ...base };

describe("webThreads", () => {
  it("lists only web comments, numbered by creation order, with replies grouped", () => {
    const reply: Comment = { id: "cmt-eeeeee", parentId: "cmt-aaaaaa", text: "ok", date: "2026-12-05T00:00:00Z", ...base };
    const t = webThreads(doc([a, plain, b, reply]));
    expect(t.map((x) => [x.thread.root.id, x.n])).toEqual([["cmt-aaaaaa", 1], ["cmt-bbbbbb", 2]]);
    expect(t[0]!.thread.replies.map((r) => r.id)).toEqual(["cmt-eeeeee"]);
  });

  it("keeps a thread's number when another is resolved or hidden", () => {
    expect(webThreads(doc([a, b, c])).map((x) => x.n)).toEqual([1, 2, 3]);
    expect(webThreads(doc([a, b, { ...c, resolved: false }])).map((x) => x.n)).toEqual([1, 2, 3]);
  });

  it("carries what the page found for each comment", () => {
    const t = webThreads(doc([a, b]), { "cmt-aaaaaa": "text", "cmt-bbbbbb": "none" });
    expect(t.map((x) => x.found)).toEqual(["text", "none"]);
  });
});

describe("visibleThreads and filterCounts", () => {
  const all = webThreads(doc([a, b, c]), { "cmt-aaaaaa": "selector", "cmt-bbbbbb": "none", "cmt-cccccc": "selector" });

  it("hides dangling and resolved threads by default", () => {
    expect(visibleThreads(all, { showDangling: false, showResolved: false }).map((t) => t.n)).toEqual([1]);
  });

  it("brings each back with its toggle", () => {
    expect(visibleThreads(all, { showDangling: true, showResolved: false }).map((t) => t.n)).toEqual([1, 2]);
    expect(visibleThreads(all, { showDangling: false, showResolved: true }).map((t) => t.n)).toEqual([1, 3]);
  });

  it("does not call a comment dangling before the page has reported on it", () => {
    const loading = webThreads(doc([a, b]));
    expect(visibleThreads(loading, { showDangling: false, showResolved: false })).toHaveLength(2);
    expect(filterCounts(loading, { showDangling: false, showResolved: false }).detached).toBe(0);
  });

  it("counts on each toggle what turning it on would add under the other toggle", () => {
    const resolvedDetached = webThreads(doc([{ ...b, resolved: true }]), { "cmt-bbbbbb": "none" });
    expect(filterCounts(all, { showDangling: false, showResolved: false })).toEqual({ detached: 1, resolved: 1 });
    expect(filterCounts(resolvedDetached, { showDangling: false, showResolved: false })).toEqual({ detached: 0, resolved: 0 });
    expect(filterCounts(resolvedDetached, { showDangling: false, showResolved: true })).toEqual({ detached: 1, resolved: 0 });
    expect(filterCounts(resolvedDetached, { showDangling: true, showResolved: false })).toEqual({ detached: 0, resolved: 1 });
  });
});

describe("pagePins", () => {
  it("sends open threads, marks the active one, and keeps dangling ones so a returning element is noticed", () => {
    const all = webThreads(doc([a, b, c]), { "cmt-bbbbbb": "none" });
    const pins = pagePins(all, "cmt-aaaaaa");
    expect(pins.map((p) => [p.id, p.n, p.active === true])).toEqual([["cmt-aaaaaa", 1, true], ["cmt-bbbbbb", 2, false]]);
    expect(pins[0]!.target.selector).toBe("#cmt-aaaaaa");
  });
});

describe("agent suggestion", () => {
  it("shows when the last comment of the thread suggests resolving", () => {
    const reply: Comment = { id: "cmt-eeeeee", parentId: "cmt-aaaaaa", text: "done", date: "2026-12-05T00:00:00Z", may_resolve: true, ...base };
    expect(agentSuggestsResolve(webThreads(doc([a, reply]))[0]!)).toBe(true);
    expect(agentSuggestsResolve(webThreads(doc([a]))[0]!)).toBe(false);
  });
});
