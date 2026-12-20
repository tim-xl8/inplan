// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Sidecar files (`<file>.inplan.md`, `.ap-plan/web/url_<host>_<hash>.inplan.md`; core's workspace/sidecar.ts) on
// disk, for the CLI: where `inplan review --src <url>` puts a page's comments when no file is named, the first text
// of a file's sidecar that `inplan open` creates, and `inplan migrate-reviews`, which turns legacy review documents
// into sidecars. Kept out of cli.ts (which runs main() on import) so it is unit-testable.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  createSidecar,
  isSidecarPath,
  LegacyReviewError,
  legacyReviewKind,
  legacyReviewMetaPath,
  mergeSidecar,
  migrateLegacyReview,
  parse,
  SIDECAR_SUFFIX,
  SidecarPathError,
  WEB_SIDECAR_DIR,
  webSidecarPath,
  type Opener,
} from "@inplan/core";
import { ReviewDocError } from "./reviewDoc";

const LEGACY_REVIEW_DIR = ".ap-plan/reviews";

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** The workspace `dir` belongs to: the nearest folder (itself or an ancestor) holding `.ap-plan`, else the nearest
 *  holding `.git`, else `dir` itself. Sidecar paths are relative to it. `stopAt` (a folder at or above `dir`) is the
 *  highest folder looked at: nothing above it is considered, so a caller can bound the search. */
export function workspaceRootFor(dir: string, stopAt?: string): string {
  const start = resolve(dir);
  const top = stopAt === undefined ? null : resolve(stopAt);
  for (const marker of [".ap-plan", ".git"]) {
    for (let d = start; ; d = dirname(d)) {
      if (marker === ".ap-plan" ? isDir(join(d, marker)) : existsSync(join(d, marker))) return d;
      if (d === top || dirname(d) === d) break;
    }
  }
  return start;
}

/** `inplan review --src <url>` with no file: the page's sidecar in the workspace (`--root`, else found from `cwd`). */
export function defaultReviewFile(src: string, cwd: string, root?: string): string {
  if (!/^https?:\/\//i.test(src.trim())) {
    throw new ReviewDocError("review: without a file, --src must be an http(s) URL; to comment on a file, run `inplan open <file>.inplan.md`");
  }
  try {
    return join(root ? resolve(cwd, root) : workspaceRootFor(cwd), ...webSidecarPath(src).split("/"));
  } catch (err) {
    if (err instanceof SidecarPathError) throw new ReviewDocError(`review: ${err.message}`);
    throw err;
  }
}

/** Is the absolute `file` a web page's sidecar (`<root>/.ap-plan/web/url_*.inplan.md`)? */
export function isWebSidecarFile(file: string): boolean {
  const parts = resolve(file).split(sep);
  const name = parts[parts.length - 1] ?? "";
  return isSidecarPath(name) && name.startsWith("url_") && parts.slice(-3, -1).join("/") === WEB_SIDECAR_DIR;
}

/** The first text of the sidecar at absolute `file`, for `inplan open` on a path that doesn't exist yet. Only a file's
 *  sidecar can be made this way: a web page's needs its URL, which `inplan review --src <url>` supplies. */
export function initialSidecarText(file: string, opts: { created: string; opener: Opener; root?: string }): string {
  if (isWebSidecarFile(file)) throw new ReviewDocError(`open: ${file} is a web page's comments and doesn't exist yet; create it with \`inplan review --src <url>\``);
  const resource = resolve(file).slice(0, -SIDECAR_SUFFIX.length);
  const root = opts.root ?? workspaceRootFor(dirname(resource));
  const rel = relative(root, resource).split(sep).join("/");
  try {
    return createSidecar({ kind: "file", path: rel }, { created: opts.created, opener: opts.opener });
  } catch (err) {
    if (err instanceof SidecarPathError) throw new ReviewDocError(`open: ${err.message}`);
    throw err;
  }
}

/** Create the sidecar at `file` if it doesn't exist (atomically, never clobbering one that appeared meanwhile).
 *  True when it created it. */
export function ensureSidecarFile(file: string, opts: { created: string; opener: Opener; root?: string }): boolean {
  if (existsSync(file)) return false;
  const text = initialSidecarText(file, opts);
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeFileSync(file, text, { flag: "wx" });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

export type MigrationStatus = "created" | "merged" | "unchanged" | "error";
export interface MigrationResult {
  /** Workspace-relative paths of the legacy document and of its sidecar (absent on an error before it is known). */
  from: string;
  to?: string;
  status: MigrationStatus;
  /** Comments added to the sidecar (all of them when it was created). */
  added?: number;
  message?: string;
}

/** The legacy review documents directly in `<root>/.ap-plan/reviews`, workspace-relative, by name. */
export function listLegacyReviews(root: string): string[] {
  const dir = join(root, ...LEGACY_REVIEW_DIR.split("/"));
  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
  } catch {
    return [];
  }
  return names.filter((n) => legacyReviewKind(n) !== null).sort().map((n) => `${LEGACY_REVIEW_DIR}/${n}`);
}

/** `created` for a migrated sidecar: its earliest comment's date, else the legacy file's modification time. */
function createdFor(text: string, file: string): string {
  let dates: string[] = [];
  try {
    dates = parse(text).comments.map((c) => c.date).filter((d) => typeof d === "string" && !Number.isNaN(Date.parse(d)));
  } catch {
    // unreadable: migrateLegacyReview reports it
  }
  dates.sort((a, b) => Date.parse(a) - Date.parse(b));
  return dates[0] ?? statSync(file).mtime.toISOString();
}

/**
 * Migrate legacy review documents of the workspace at `root` to sidecars: `files` (workspace-relative or absolute
 * paths), or every one in `.ap-plan/reviews`. A sidecar that exists only gains the comments it lacks, so running
 * this again reports "unchanged". The legacy files are left as they are.
 */
export function migrateReviews(root: string, files?: readonly string[]): MigrationResult[] {
  const absRoot = resolve(root);
  const rels = files && files.length > 0 ? files.map((f) => relative(absRoot, resolve(absRoot, f)).split(sep).join("/")) : listLegacyReviews(absRoot);
  const results: MigrationResult[] = [];
  for (const from of rels) {
    try {
      if (from.startsWith("../") || from === "..") throw new LegacyReviewError(`${from}: outside the workspace ${absRoot}`);
      const abs = join(absRoot, ...from.split("/"));
      const text = readFileSync(abs, "utf8");
      const metaPath = legacyReviewMetaPath(from);
      const metaAbs = metaPath ? join(absRoot, ...metaPath.split("/")) : null;
      const meta = metaAbs && existsSync(metaAbs) ? readFileSync(metaAbs, "utf8") : null;
      const migrated = migrateLegacyReview({ path: from, text, meta, created: createdFor(text, abs), root: absRoot });
      const target = join(absRoot, ...migrated.path.split("/"));
      if (!existsSync(target)) {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, migrated.text, { flag: "wx" });
        results.push({ from, to: migrated.path, status: "created", added: parse(migrated.text).comments.length });
        continue;
      }
      const existing = readFileSync(target, "utf8");
      const merged = mergeSidecar(existing, migrated.text);
      if (merged.added > 0) writeFileSync(target, merged.text);
      results.push({ from, to: migrated.path, status: merged.added > 0 ? "merged" : "unchanged", added: merged.added });
    } catch (err) {
      results.push({ from, status: "error", message: (err as Error).message });
    }
  }
  return results;
}
