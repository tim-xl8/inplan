// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Legacy review documents -> sidecar files (sidecar.ts). Two kinds were written before sidecars:
//   <name>.review.html   a page review: a wrapper page whose iframe's data-inplan-src is the page (a URL, or a path
//                         relative to the review document's folder), comments in the usual block
//   file-<32hex>.md      a file review (AgentPool, .ap-plan/reviews/): a private copy of a Markdown file with span
//   file-<32hex>.review.html  comments, or a comments-only wrapper for other formats; the file's workspace path is in
//                         file-<32hex>.json beside it ({ relative, version })
// Migration is explicit (the caller decides when) and pure: it returns the sidecar's path and text and never touches
// the old file, which stays readable. Merging a migration into an existing sidecar only adds comments it lacks, so
// running it again changes nothing.

import { anchorText } from "../anchors";
import { parse, serialize } from "../document";
import { checkIntegrity } from "../integrity";
import { readReviewSrc } from "../review";
import type { Comment, ParsedDocument } from "../types";
import type { Access, ResourceLocation } from "./contract";
import { sha256Hex } from "./sha256";
import { sidecarFrontMatter, sidecarPath, sidecarSource, SidecarPathError } from "./sidecar";

export class LegacyReviewError extends Error {}

const FILE_REVIEW_RE = /^file-([a-f0-9]{32})\.(?:md|review\.html)$/;
const PAGE_REVIEW_RE = /\.review\.html$/i;

const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const dirName = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

/** "file" for a file review (file-<32hex>.md / .review.html), "page" for any other `*.review.html`, else null. */
export function legacyReviewKind(path: string): "file" | "page" | null {
  const name = baseName(path);
  if (FILE_REVIEW_RE.test(name)) return "file";
  return PAGE_REVIEW_RE.test(name) ? "page" : null;
}

/** The metadata file a file review's workspace path is kept in (file-<32hex>.json beside it), or null. */
export function legacyReviewMetaPath(path: string): string | null {
  const m = FILE_REVIEW_RE.exec(baseName(path));
  if (!m) return null;
  const dir = dirName(path);
  return `${dir ? `${dir}/` : ""}file-${m[1]}.json`;
}

/** Resolve `rel` against the workspace-relative folder `dir`, refusing anything that leaves the workspace. */
function joinInside(dir: string, rel: string): string {
  const out = dir ? dir.split("/") : [];
  for (const seg of rel.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) throw new LegacyReviewError(`review source leaves the workspace: ${rel}`);
      out.pop();
    } else out.push(seg);
  }
  return out.join("/");
}

export interface LegacyReviewInput {
  /** The legacy document's workspace-relative path (".ap-plan/reviews/web-a-com-0123456789abcdef.review.html"). */
  path: string;
  text: string;
  /** For a file review: the text of its file-<32hex>.json (see {@link legacyReviewMetaPath}). */
  meta?: string | null;
  /** The new sidecar's `created` (ISO-8601); supplied by the caller, no clock is read here. */
  created: string;
  /** The workspace's absolute root ("/workspace"), to map an absolute file source inside it. */
  root?: string;
  /** The sidecar's Access. Default "review": a legacy review was commented on, never changed. */
  access?: Access;
}

export interface MigratedSidecar {
  /** Workspace-relative path of the sidecar. */
  path: string;
  text: string;
  location: ResourceLocation;
}

/** The resource a page review points at, from its data-inplan-src. */
function pageLocation(input: LegacyReviewInput, body: string): ResourceLocation {
  const src = readReviewSrc(body);
  if (src === null || src.trim() === "") throw new LegacyReviewError(`${input.path}: the review document has no source`);
  const s = src.trim();
  if (/^https?:\/\//i.test(s)) return { kind: "url", url: s };
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[a-z]:[\\/]/i.test(s)) throw new LegacyReviewError(`${input.path}: unsupported review source: ${s}`);
  const slashed = s.replace(/\\/g, "/");
  if (slashed.startsWith("/") || /^[a-z]:\//i.test(slashed)) {
    const root = input.root?.replace(/\\/g, "/").replace(/\/+$/, "");
    if (!root || !slashed.startsWith(`${root}/`)) throw new LegacyReviewError(`${input.path}: the review source is outside the workspace: ${s}`);
    return { kind: "file", path: joinInside("", slashed.slice(root.length + 1)) };
  }
  return { kind: "file", path: joinInside(dirName(input.path), slashed) };
}

/** The file a file review is about, from its metadata (checked against the name's key, as AgentPool writes it). */
function fileLocation(input: LegacyReviewInput): ResourceLocation {
  const key = FILE_REVIEW_RE.exec(baseName(input.path))![1]!;
  if (typeof input.meta !== "string") throw new LegacyReviewError(`${input.path}: the file review's metadata (${legacyReviewMetaPath(input.path)}) is missing`);
  let meta: unknown;
  try {
    meta = JSON.parse(input.meta);
  } catch {
    throw new LegacyReviewError(`${input.path}: the file review's metadata is not JSON`);
  }
  const { relative, version } = (meta ?? {}) as { relative?: unknown; version?: unknown };
  if (typeof relative !== "string" || typeof version !== "string") throw new LegacyReviewError(`${input.path}: the file review's metadata has no file path`);
  if (sha256Hex(JSON.stringify([relative, version])).slice(0, 32) !== key) throw new LegacyReviewError(`${input.path}: the file review's metadata does not match its name`);
  return { kind: "file", path: relative };
}

/** A span comment's anchor lives in the legacy document's body, which the sidecar does not keep: it becomes a
 *  document-level comment whose text starts with the anchored passage as a quote. Every other field is kept. */
function detachSpans(doc: ParsedDocument): Comment[] {
  return doc.comments.map((c) => {
    if (c.parentId !== undefined || c.anchor === "doc") return c;
    const quote = anchorText(doc.body, c.id);
    const text = quote && quote.trim() ? `${quote.trim().split("\n").map((l) => `> ${l}`).join("\n")}\n\n${c.text}` : c.text;
    return { ...c, anchor: "doc" as const, text };
  });
}

/** The sidecar a legacy review document becomes: its path, and its text with every comment thread kept. */
export function migrateLegacyReview(input: LegacyReviewInput): MigratedSidecar {
  const kind = legacyReviewKind(input.path);
  if (!kind) throw new LegacyReviewError(`${input.path}: not a legacy review document (*.review.html or file-<hex>.md)`);
  let doc: ParsedDocument;
  try {
    doc = parse(input.text);
  } catch (err) {
    throw new LegacyReviewError(`${input.path}: ${(err as Error).message}`);
  }
  try {
    const location = kind === "file" ? fileLocation(input) : pageLocation(input, doc.body);
    const path = sidecarPath(location);
    if (path === null) throw new LegacyReviewError(`${input.path}: its source has no sidecar`);
    const body = sidecarFrontMatter(sidecarSource(location)!, { created: input.created, access: input.access ?? "review", extra: { "migrated-from": input.path } });
    const next: ParsedDocument = { body, comments: detachSpans(doc), version: doc.version };
    const integrity = checkIntegrity(next);
    if (!integrity.ok) throw new LegacyReviewError(`${input.path}: ${integrity.errors.map((e) => e.message).join("; ")}`);
    return { path, text: serialize(next), location };
  } catch (err) {
    if (err instanceof SidecarPathError) throw new LegacyReviewError(`${input.path}: ${err.message}`);
    throw err;
  }
}

/** Add `incoming`'s comments that `existing` lacks (by id) to `existing`, keeping its front matter and its comments.
 *  Returns `existing` unchanged, byte for byte, when there is nothing to add. */
export function mergeSidecar(existing: string, incoming: string): { text: string; added: number } {
  const have = parse(existing);
  const ids = new Set(have.comments.map((c) => c.id));
  const added = parse(incoming).comments.filter((c) => !ids.has(c.id));
  if (added.length === 0) return { text: existing, added: 0 };
  return { text: serialize({ ...have, comments: [...have.comments, ...added] }), added: added.length };
}
