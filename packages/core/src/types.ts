// SPDX-License-Identifier: AGPL-3.0-or-later

/** A selectable option presented inside a question comment. */
export interface Choice {
  label: string;
  description?: string;
}

/** Structured question payload attached to a comment (agent -> human). */
export interface Question {
  /**
   * false = multiple choice (radio, exactly one).
   * true  = multiple selection (checkbox, any number).
   */
  multiSelect: boolean;
  choices: Choice[];
}

/** Where on a web page a comment points (a review document's page). Stored on a document-level
 *  comment; whether the element still exists is derived by the viewer at render time, never stored. */
export interface WebTarget {
  /** Lower-case tag name of the picked element. */
  tag: string;
  /** CSS selector that matched exactly the element when it was picked. */
  selector: string;
  /** The element's visible text, trimmed (about 120 chars): the fallback when the selector stops matching. */
  text: string;
  /** Page coordinates in the page's own (unscaled) space, and the viewport it was measured in. */
  box: { x: number; y: number; w: number; h: number };
  vw: number;
  vh: number;
  /** Child-frame key when the element is inside an iframe of the page; absent for the top frame. */
  f?: string;
  /** Page URL and title when the comment was made (a review document can follow links). */
  url?: string;
  title?: string;
  /** A change to the element's text the comment asks for: its content (HTML) as it was, and as it should be. */
  edit?: { before: string; after: string };
  /** The part of an image, a graphic or a video the comment is on: the square around the circle drawn there, in
   *  fractions of the element's box. It can go past an edge. Absent: the whole element. */
  part?: { x: number; y: number; w: number; h: number };
  /** The whole of an image, a graphic or a video was asked for, by its label. */
  whole?: boolean;
  /** The element of a graphic (a bar, a label) that is circled. */
  on?: { selector: string; text: string };
  /** Where a video was, in seconds. */
  at?: number;
}

/** A single comment / reply / answer, stored in the document's data block. */
export interface Comment {
  /** `cmt-` + 6 base36 chars. */
  id: string;
  /** Present on replies/answers: id of the parent comment. */
  parentId?: string;
  /** "doc" = document-level (no body anchor link). Absent = span comment (exactly one body link). */
  anchor?: "doc";
  /** Comment body / free-text / "Other" note. */
  text: string;
  /** "Name <email>"; the agent uses a model-qualified author, e.g. "Opus 4.8 <claude@inplan.ai>". */
  author: string;
  /** ISO-8601 timestamp. */
  date: string;
  resolved: boolean;
  /** The agent's resolve suggestion: set on a thread it has incorporated. The agent never sets
   *  `resolved` itself — the app/human owns that. When the thread's *last* comment carries this,
   *  the editor resolves it (auto-resolve on) or shows an "Agent suggested to resolve" badge (off). */
  may_resolve?: boolean;
  /** Choice-based question (agent -> human). */
  question?: Question;
  /** Answer replies: the chosen choice labels (length 1 for multiple choice, 0..n for multiple selection). */
  selected?: string[];
  /** Whether this comment is addressed to the agent. Absent/true = "talk to the agent" (it feeds the
   *  agent's context + wakes a turn); `false` = a **memo** ("leave a memo") the agent ignores — excluded
   *  from what the agent reads ({@link docForAgent}) and never a wake event. Lets a human jot a note for
   *  teammates (or themselves) without summoning the agent, in instant or turn mode. */
  agent?: boolean;
  /** Review documents: the page element this comment points at. Only on a document-level root
   *  comment (`anchor: "doc"`, no body link), so every reader that already understands doc comments
   *  keeps working; see {@link isWebComment}. */
  target?: WebTarget;
  /** Emails of users @-mentioned in `text` via the composer's mention picker (not derived by
   *  re-parsing `text`). Cloud-only: hosts without an org roster (desktop) never populate this. */
  mentions?: string[];
}

/** A parsed document: the Markdown body plus the structured comments. */
export interface ParsedDocument {
  /** The Markdown body, with the inplan data block removed. */
  body: string;
  /** Comments parsed from the data block. */
  comments: Comment[];
  /**
   * Data-block schema version (from the `<!--inplan vN` marker). Absent on
   * legacy documents, which `parse` reports as version 1; `serialize` always
   * stamps it so future format changes can be detected and migrated.
   */
  version?: number;
}

/** A reply/answer carries a parentId. */
export function isReply(c: Comment): boolean {
  return c.parentId !== undefined;
}

/** A document-level comment is anchored to the whole document, not a span. */
export function isDocComment(c: Comment): boolean {
  return c.anchor === "doc";
}

/** A span comment is anchored to a body span via exactly one in-body link. */
export function isSpanComment(c: Comment): boolean {
  return !isReply(c) && !isDocComment(c);
}

/** A document-level root comment that points at an element of the reviewed page. */
export function isWebComment(c: Comment): boolean {
  return c.parentId === undefined && c.anchor === "doc" && c.target !== undefined;
}
