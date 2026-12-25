// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, it } from "vitest";
import { linkTarget } from "../src/RenderedMarkdown";

it("links to web and mail addresses and files, and to nothing that runs", () => {
  expect(linkTarget("example.com/a")).toBe("https://example.com/a");
  expect(linkTarget(" https://x.test ")).toBe("https://x.test");
  expect(linkTarget("a@b.co")).toBe("mailto:a@b.co");
  expect(linkTarget("other.md")).toBe("other.md");
  expect(linkTarget("./docs/a.md#x")).toBe("./docs/a.md#x");
  for (const bad of ["", "javascript:alert(1)", "data:text/html,x", "vbscript:x"]) expect(linkTarget(bad)).toBeNull();
});
