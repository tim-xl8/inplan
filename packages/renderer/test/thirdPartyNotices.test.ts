// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Office plugin redistributes four third-party renderers (inlined into the sandboxed frame). Their notices, the
// lockfile pin of the one that does not come from npm, and their own license banners must all keep holding.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { frameDocument } from "../src/plugins/office/frame";
import { rendererScripts, type OfficeKind } from "../src/plugins/office/sources";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(root + path, "utf8");
const pins = JSON.parse(read("packages/renderer/package.json")).dependencies as Record<string, string>;
const lock = JSON.parse(read("package-lock.json")).packages as Record<string, { version: string; resolved?: string; integrity?: string; license?: string }>;
const notices = read("THIRD-PARTY-NOTICES.md");
const RENDERERS = ["docx-preview", "jszip", "pptx-preview", "xlsx"] as const;

describe("third-party notices", () => {
  it.each(RENDERERS)("lists %s at the version the package pins, with its license", (name) => {
    // Pinned exactly: a version, or (xlsx, which does not come from npm) the tarball URL of that version.
    const version = lock[`node_modules/${name}`]!.version;
    expect(pins[name], `${name} is pinned exactly`).toMatch(new RegExp(`^${version.replace(/\./g, "\\.")}$|^https://cdn\\.sheetjs\\.com/xlsx-${version.replace(/\./g, "\\.")}/`));
    expect(notices).toMatch(new RegExp(`\\| ${name.replace("xlsx", "xlsx \\(SheetJS\\)")} \\| ${version.replace(/\./g, "\\.")} \\|`));
    expect(notices).toContain(`## ${name === "xlsx" ? "xlsx (SheetJS)" : name} ${version}`);
  });

  it("records that the project elects the MIT license for jszip, and keeps the license texts it relies on", () => {
    expect(notices).toContain("MIT OR GPL-3.0-or-later: **inplan elects MIT**");
    expect(notices).toMatch(/## jszip [\d.]+: MIT \(elected\)\n\nThe MIT License/);
    expect(notices).toContain("Permission is hereby granted, free of charge");
    expect(notices).toContain("Apache License\n                           Version 2.0, January 2004");
    expect(notices).toContain("Redistribution and use in source and binary forms"); // zrender, BSD-3-Clause
    expect(notices).toContain("The Apache Software Foundation"); // echarts' NOTICE
    expect(notices).toContain("Copyright (C) 2012-present SheetJS LLC");
    expect(read("NOTICE")).toContain("THIRD-PARTY-NOTICES.md");
  });

  it("flags what it cannot say (pptx-preview's missing license text and holder)", () => {
    expect(notices).toMatch(/Open points for counsel/);
    expect(notices).toMatch(/pptx-preview.*ships no license file/s);
  });
});

describe("the SheetJS dependency, which does not come from npm", () => {
  it("is pinned to the SheetJS CDN tarball with an integrity hash, and its license is recorded", () => {
    const entry = lock["node_modules/xlsx"]!;
    expect(pins.xlsx).toContain("cdn.sheetjs.com");
    expect(entry.resolved).toBe(`https://cdn.sheetjs.com/xlsx-${entry.version}/xlsx-${entry.version}.tgz`);
    expect(entry.integrity).toMatch(/^sha512-/);
    expect(entry.license).toBe("Apache-2.0");
  });
});

describe("the renderers' own license banners reach the frame unchanged", () => {
  it.each<[OfficeKind, RegExp[]]>([
    ["docx", [/JSZip v[\d.]+/, /Dual licenced under the MIT license or GPLv3/, /@license\s+\* docx-preview/, /Released under Apache License 2\.0/]],
    ["xlsx", [/\/\*! xlsx\.js \(C\) 2013-present SheetJS -- http:\/\/sheetjs\.com \*\//]],
  ])("%s", async (kind, banners) => {
    const scripts = await rendererScripts(kind);
    const html = frameDocument(kind, scripts, "nonce");
    for (const banner of banners) {
      expect(scripts.join("\n")).toMatch(banner); // the build does not strip it...
      expect(html).toMatch(banner); // ...and inlining it into the frame does not either
    }
  }, 60_000);

  it("pptx has no banner of its own, and the one notice inside its bundle survives inlining", async () => {
    const scripts = await rendererScripts("pptx");
    const [script] = scripts;
    expect(script!.trimStart().startsWith("!function")).toBe(true);
    expect(script).not.toMatch(/@license/);
    const copyrights = script!.match(/Copyright[^\n]*/g);
    expect(copyrights).toEqual(["Copyright (c) 2013, Baidu Inc."]);
    expect(frameDocument("pptx", scripts, "nonce")).toContain("Copyright (c) 2013, Baidu Inc.");
    expect(notices).toContain("Copyright (c) 2013, Baidu Inc.");
    expect(notices).toContain("Copyright (c) 2017, Baidu Inc."); // zrender's own license text
  }, 60_000);
});
