// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The workspace shell's stylesheet rules that carry accessibility and theming decisions: colors come from the
// tokens, every control shows keyboard focus, and touch gets bigger targets. (They are CSS, so the check is on the
// rules as written.)

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const css = readFileSync(fileURLToPath(new URL("../src/styles.css", import.meta.url)), "utf8");
const wsLines = css.split("\n").filter((l) => /^\.ap-ws/.test(l) || /^\s+\.ap-ws/.test(l));
const rule = (selector: string): string => {
  const line = css.split("\n").find((l) => l.startsWith(`${selector} {`));
  if (!line) throw new Error(`no rule for ${selector}`);
  return line;
};

describe("workspace stylesheet", () => {
  it("has rules for it", () => {
    expect(wsLines.length).toBeGreaterThan(30);
  });

  it("uses the theme's tokens, not one-off hex colors, in every workspace rule", () => {
    const hex = wsLines.filter((l) => /#[0-9a-fA-F]{3,8}\b/.test(l));
    expect(hex).toEqual([]);
    expect(rule(".ap-ws-send")).toContain("color: var(--bg)");
    expect(css).toMatch(/\.ap-ws-tab\[data-access="review"\] \.ap-ws-badge[^{]*\{[^}]*color-mix\(in srgb, var\(--amber\) 18%, var\(--bg\)\)/);
    expect(rule(".ap-ws-frame")).toContain("background: Canvas");
  });

  it("shows keyboard focus on every control it draws", () => {
    const block = css.split("\n").find((l) => l.includes(":focus-visible") && l.includes(".ap-ws-send"));
    expect(block).toBeTruthy();
    for (const selector of [".ap-ws-tab-btn", ".ap-ws-tool", ".ap-ws-send", ".ap-ws-newtab", ".ap-ws-empty-action", ".ap-ws-notice-retry", ".ap-ws-find"]) {
      expect(block).toContain(`${selector}:focus-visible`);
    }
    expect(block).toContain("outline: 2px solid var(--accent)");
    expect(css).toMatch(/\.ap-ws-tab:focus-visible \{[^}]*var\(--accent\)/); // the tab itself had its ring already
  });

  it("makes the tab's small buttons 24px to hit without growing them, and bigger again for a coarse pointer", () => {
    expect(css).toMatch(/\.ap-ws-tab-btn::before \{ content: ""; position: absolute; inset: -3px; \}/); // 18 + 2 x 3 = 24
    expect(css).toMatch(/\.ap-ws-tab-btn \{ position: relative; \}/); // so the ::before area is placed on the button
    const coarse = css.slice(css.indexOf("@media (pointer: coarse)"));
    const block = coarse.slice(0, coarse.indexOf("\n}\n"));
    expect(block).toMatch(/\.ap-ws-tab-btn \{[^}]*width: 28px; height: 28px/);
    expect(block).toMatch(/\.ap-ws-tool \{[^}]*height: 36px/);
    expect(block).toMatch(/\.ap-ws-newtab \{[^}]*height: 36px/);
    expect(block).toMatch(/\.ap-ws-send \{[^}]*height: 36px/);
    expect(block).toMatch(/\.ap-ws-tab \{ gap: 10px; \}/); // the menu and close buttons apart
  });

  it("puts the failure and confirmation line over the shell, above the menu layer", () => {
    expect(rule(".ap-ws")).toContain("position: relative");
    const toast = rule(".ap-ws-toast");
    expect(toast).toContain("position: absolute");
    expect(Number(/z-index: (\d+)/.exec(toast)![1])).toBeGreaterThan(Number(/z-index: (\d+)/.exec(rule(".ap-ws-menu"))![1]));
  });
});
