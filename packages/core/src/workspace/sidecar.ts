// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Sidecar files: the `.inplan.md` that holds a resource's comments (contract.ts, "sidecar naming").
//   file "docs/report.docx"    -> "docs/report.docx.inplan.md", beside the file
//   url  "https://a.com/x?y=1" -> ".ap-plan/web/url_a.com_<first 12 hex of sha256(url)>.inplan.md"
//   plan, new tab              -> none
// A sidecar is an ordinary inplan document: YAML front matter (source, access, created) as its body, then the
// usual `<!--inplan vN ... -->` comment block. Browser-safe and synchronous (the hash is ./sha256.ts), so the
// workspace shell, the CLI and any host name a resource's sidecar the same way.

import { ACCESS_MODES, defaultAccess, type Access, type Opener, type ResourceLocation, type SidecarNaming } from "./contract";
import { sha256Hex } from "./sha256";
import { serialize } from "../document";

export const SIDECAR_SUFFIX = ".inplan.md";
/** Workspace-relative folder of web pages' sidecars. */
export const WEB_SIDECAR_DIR = ".ap-plan/web";
/** Hex digits of sha256(url) in a web sidecar's name. */
export const WEB_SIDECAR_HASH_LENGTH = 12;
/** Longest host part of a web sidecar's name, so the whole name stays well under the 255-byte file name limit. */
export const WEB_SIDECAR_HOST_MAX = 100;

export class SidecarPathError extends Error {}

export function isSidecarPath(path: string): boolean {
  return path.toLowerCase().endsWith(SIDECAR_SUFFIX);
}

/** A workspace-relative path, checked: no "..", ".", or empty segment, not absolute (no leading "/", no drive
 *  letter), no backslash and no control character. Returns it unchanged; throws {@link SidecarPathError}. */
export function checkWorkspacePath(path: string): string {
  if (typeof path !== "string" || path.length === 0) throw new SidecarPathError("sidecar: the path is empty");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) throw new SidecarPathError(`sidecar: the path contains a control character: ${JSON.stringify(path)}`);
  if (path.includes("\\")) throw new SidecarPathError(`sidecar: use "/" in workspace paths, not "\\": ${path}`);
  if (path.startsWith("/") || /^[a-z]:/i.test(path)) throw new SidecarPathError(`sidecar: the path must be relative to the workspace: ${path}`);
  if (path.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new SidecarPathError(`sidecar: the path must stay inside the workspace, without ".", ".." or empty parts: ${path}`);
  }
  return path;
}

/** The URL a web sidecar is named after and records: http(s) only, without its fragment (a fragment points
 *  inside the same page) or credentials (which must not end up in a file). Throws {@link SidecarPathError}. */
export function sidecarUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    throw new SidecarPathError(`sidecar: not a URL: ${url}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new SidecarPathError(`sidecar: only http(s) pages have a web sidecar, not ${u.protocol}`);
  u.hash = "";
  u.username = "";
  u.password = "";
  return u.href;
}

/** The host part of a web sidecar's name: the punycode host in lower case, only [a-z0-9.-] (anything else,
 *  such as an IPv6 address's colons, becomes "_"), with a non-default port as "_<port>". */
function hostPart(u: URL): string {
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/[^a-z0-9.-]+/g, "_").slice(0, WEB_SIDECAR_HOST_MAX) || "_";
  return u.port ? `${host}_${u.port}` : host;
}

/** The workspace-relative sidecar of a web page. */
export function webSidecarPath(url: string): string {
  const normalized = sidecarUrl(url);
  const hash = sha256Hex(normalized).slice(0, WEB_SIDECAR_HASH_LENGTH);
  return `${WEB_SIDECAR_DIR}/url_${hostPart(new URL(normalized))}_${hash}${SIDECAR_SUFFIX}`;
}

/** The workspace-relative sidecar of a file, beside it. */
export function fileSidecarPath(path: string): string {
  const p = checkWorkspacePath(path);
  const name = p.slice(p.lastIndexOf("/") + 1);
  if (new TextEncoder().encode(name + SIDECAR_SUFFIX).length > 255) throw new SidecarPathError(`sidecar: the file name is too long for a sidecar beside it: ${name}`);
  return p + SIDECAR_SUFFIX;
}

/**
 * The workspace-relative path of a location's sidecar, or null when it has none: plan.md and a new tab, and a file
 * that is itself a sidecar (it is its own document). Throws {@link SidecarPathError} for a path that leaves the
 * workspace or a URL that is not http(s).
 */
export function sidecarPath(location: ResourceLocation): string | null {
  switch (location.kind) {
    case "plan":
    case "new":
      return null;
    case "file":
      if (location.path === "plan.md" || isSidecarPath(location.path)) {
        checkWorkspacePath(location.path);
        return null;
      }
      return fileSidecarPath(location.path);
    case "url":
      return webSidecarPath(location.url);
  }
}

export const sidecarNaming: SidecarNaming = { sidecarPath };

// ---------- front matter ----------

export interface SidecarMeta {
  /** The resource: an http(s) URL, or a workspace-relative path. null when the front matter has none. */
  source: string | null;
  /** null when absent or not one of the contract's modes (the caller then uses its default). */
  access: Access | null;
  created: string | null;
}

interface FrontMatter {
  /** Index of the first line of the block (the opening "---"), its closing line, and the lines themselves. */
  open: number;
  close: number;
  lines: string[];
  eol: string;
}

/** The leading `---` ... `---` block, allowing a BOM, blank lines before it, CRLF and trailing spaces. */
function findFrontMatter(text: string): FrontMatter | null {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  let open = 0;
  while (open < lines.length && lines[open]!.trim() === "") open++;
  if (open >= lines.length || lines[open]!.trimEnd() !== "---") return null;
  for (let close = open + 1; close < lines.length; close++) {
    const l = lines[close]!.trimEnd();
    if (l === "---" || l === "...") return { open, close, lines, eol };
    if (l.startsWith("<!--inplan")) return null; // ran into the comment block: not front matter
  }
  return null;
}

const FIELD_RE = /^\s*([A-Za-z][A-Za-z0-9_-]*)\s*:(.*)$/;

/** A YAML scalar as written by hand: "double" (JSON escapes), 'single' ('' for '), or plain (a " #" comment cut). */
function scalar(raw: string): string {
  const v = raw.trim();
  if (v.startsWith('"')) {
    const end = v.lastIndexOf('"');
    if (end > 0) {
      try {
        return JSON.parse(v.slice(0, end + 1)) as string;
      } catch {
        return v.slice(1, end);
      }
    }
    return v.slice(1);
  }
  if (v.startsWith("'")) {
    const end = v.lastIndexOf("'");
    return (end > 0 ? v.slice(1, end) : v.slice(1)).replace(/''/g, "'");
  }
  return v.replace(/\s+#.*$/, "").trim();
}

/** A value as one line of YAML: plain when that reads back unchanged, else double-quoted (JSON is valid YAML). */
function yamlValue(value: string): string {
  return /^[A-Za-z0-9_./+-][A-Za-z0-9_./:+-]*$/.test(value) && !/:$/.test(value) ? value : JSON.stringify(value);
}

function readFields(text: string): Map<string, string> {
  const fields = new Map<string, string>();
  const fm = findFrontMatter(text);
  if (!fm) return fields;
  for (const line of fm.lines.slice(fm.open + 1, fm.close)) {
    const m = FIELD_RE.exec(line);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    if (!fields.has(key)) fields.set(key, scalar(m[2]!));
  }
  return fields;
}

/** Read Access tolerantly: any case, quoted or not, and the menu's labels ("Agent only", "User only"). */
export function parseAccess(value: string | null | undefined): Access | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase().replace(/[\s_]+/g, "-").replace(/-only$/, "");
  return (ACCESS_MODES as readonly string[]).includes(v) ? (v as Access) : null;
}

/** The sidecar's front matter: { source, access, created }, each null when absent or unreadable. Never throws. */
export function readSidecarMeta(text: string): SidecarMeta {
  const fields = readFields(text);
  const str = (key: string): string | null => {
    const v = fields.get(key);
    return v === undefined || v === "" ? null : v;
  };
  return { source: str("source"), access: parseAccess(fields.get("access")), created: str("created") };
}

/** Set one front matter field (replacing its first occurrence, else adding it at the end of the block), adding a
 *  block when the text has none. Everything outside that one line is kept byte for byte. */
export function setFrontMatterField(text: string, key: string, value: string): string {
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(key)) throw new Error(`sidecar: bad front matter key: ${key}`);
  const line = `${key}: ${yamlValue(value)}`;
  const fm = findFrontMatter(text);
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  if (!fm) {
    const rest = text.replace(/^\uFEFF/, "");
    if (rest.trim() === "") return serialize({ body: `---\n${line}\n---`, comments: [] });
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    return `${bom}---${eol}${line}${eol}---${eol}${eol}${rest}`;
  }
  const lines = [...fm.lines];
  const at = lines.slice(fm.open + 1, fm.close).findIndex((l) => FIELD_RE.exec(l)?.[1]!.toLowerCase() === key.toLowerCase());
  if (at >= 0) lines[fm.open + 1 + at] = line;
  else lines.splice(fm.close, 0, line);
  return bom + lines.join(fm.eol);
}

/** The text with its Access set (the tab menu's Access group). */
export function setSidecarAccess(text: string, access: Access): string {
  if (!ACCESS_MODES.includes(access)) throw new Error(`sidecar: unknown access mode: ${String(access)}`);
  return setFrontMatterField(text, "access", access);
}

/** The text with its source replaced (a dev server moved ports, a file was renamed). */
export function setSidecarSource(text: string, source: string): string {
  return setFrontMatterField(text, "source", source);
}

/** What a location's sidecar records as its source: the URL (as {@link sidecarUrl} normalizes it) or the path. */
export function sidecarSource(location: ResourceLocation): string | null {
  switch (location.kind) {
    case "file":
      return checkWorkspacePath(location.path);
    case "url":
      return sidecarUrl(location.url);
    default:
      return null;
  }
}

export interface CreateSidecarOptions {
  /** When the sidecar is made (ISO-8601). Supplied by the caller: no clock is read here. */
  created: string;
  /** Defaults to the contract's default for `opener` (member: "shared", agent: "agent"). */
  access?: Access;
  opener?: Opener;
  /** Extra front matter after the standard fields, such as `migrated-from`. */
  extra?: Record<string, string>;
}

/** The front matter lines of a new sidecar, without the comment block. */
export function sidecarFrontMatter(source: string, opts: CreateSidecarOptions): string {
  const access = opts.access ?? defaultAccess(opts.opener ?? "member");
  const lines = ["---", `source: ${JSON.stringify(source)}`, `access: ${access}`, `created: ${yamlValue(opts.created)}`];
  for (const [k, v] of Object.entries(opts.extra ?? {})) lines.push(`${k}: ${yamlValue(v)}`);
  lines.push("---");
  return lines.join("\n");
}

/** The initial text of a location's sidecar: front matter and an empty comment block. Throws {@link SidecarPathError}
 *  for a location without a sidecar (plan.md, a new tab, a sidecar file) or a bad path/URL. */
export function createSidecar(location: ResourceLocation, opts: CreateSidecarOptions): string {
  if (sidecarPath(location) === null) throw new SidecarPathError(`sidecar: a ${location.kind === "file" ? "sidecar or plan file" : location.kind} has no sidecar`);
  return serialize({ body: sidecarFrontMatter(sidecarSource(location)!, opts), comments: [] });
}

/**
 * The resource a sidecar belongs to, from its workspace-relative path and (for a web sidecar) its text: a file
 * sidecar's resource is the file beside it, whatever its front matter says; a web sidecar's is its `source` URL.
 * null when it cannot be told (a web sidecar whose source is missing or not http(s)).
 */
export function sidecarResource(path: string, text: string | null): ResourceLocation | null {
  if (!isSidecarPath(path)) return null;
  const base = path.slice(0, -SIDECAR_SUFFIX.length);
  if (path.startsWith(`${WEB_SIDECAR_DIR}/url_`) && !base.slice(WEB_SIDECAR_DIR.length + 1).includes("/")) {
    const source = text === null ? null : readSidecarMeta(text).source;
    if (!source) return null;
    try {
      return { kind: "url", url: sidecarUrl(source) };
    } catch {
      return null;
    }
  }
  return { kind: "file", path: base };
}
