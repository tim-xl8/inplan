// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Pure logic for a review document's comments: which threads point at the page, how they are
// numbered, whether their element was found, and which ones the rail and the page show.

import { isWebComment, type ParsedDocument, type WebTarget } from "@inplan/core";
import { buildThreads, suggestsResolve, type Thread } from "../docOps";

/** How a comment's element was found on the page: by its selector, by its text, or not at all. */
export type FoundBy = "selector" | "text" | "none";

export interface WebThread {
  thread: Thread;
  /** 1-based, by creation order among ALL web threads, so a number never changes when another
   *  thread is resolved or hidden. */
  n: number;
  target: WebTarget;
  /** Absent until the page has reported on this comment. */
  found: FoundBy | undefined;
}

/** A thread is dangling when the page looked for its element and found nothing. A comment the page
 *  has not reported on yet is not dangling, so a loading page does not flash every thread as lost. */
export const isDangling = (t: WebThread): boolean => t.found === "none";

export function webThreads(doc: ParsedDocument, states: Readonly<Record<string, FoundBy>> = {}): WebThread[] {
  const out: WebThread[] = [];
  for (const thread of buildThreads(doc.comments)) {
    if (!isWebComment(thread.root)) continue;
    out.push({ thread, n: out.length + 1, target: thread.root.target!, found: states[thread.root.id] });
  }
  return out;
}

export interface Filter {
  showDangling: boolean;
  showResolved: boolean;
}

/** The threads the rail lists. Dangling ones are hidden by default, like orphaned span comments in
 *  the Markdown editor's rail, and come back with the toggle; resolved ones too. */
export function visibleThreads(all: WebThread[], f: Filter): WebThread[] {
  return all.filter((t) => (f.showDangling || !isDangling(t)) && (f.showResolved || !t.thread.root.resolved));
}

export interface PagePin {
  id: string;
  n: number;
  target: WebTarget;
  active?: boolean;
}

/** The pins the page draws: open threads only. A dangling one is still sent, so the page can report
 *  when its element comes back, but the page draws nothing for an element it cannot find. */
export function pagePins(all: WebThread[], activeId: string | null): PagePin[] {
  return all
    .filter((t) => !t.thread.root.resolved)
    .map((t) => ({ id: t.thread.root.id, n: t.n, target: t.target, ...(t.thread.root.id === activeId ? { active: true } : {}) }));
}

export const agentSuggestsResolve = (t: WebThread): boolean => suggestsResolve(t.thread);

/** What each filter toggle would add if turned on, given the other toggle's current state, so the
 *  count on the toggle matches what appears. */
export function filterCounts(all: WebThread[], f: Filter): { detached: number; resolved: number } {
  return {
    detached: all.filter((t) => isDangling(t) && (f.showResolved || !t.thread.root.resolved)).length,
    resolved: all.filter((t) => t.thread.root.resolved && (f.showDangling || !isDangling(t))).length,
  };
}
