// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Dispatch of the sidecar commands through main(): `inplan review --src <url>` with no file, and
// `inplan migrate-reviews`. Each test passes --root so nothing depends on this process's CWD.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReviewBody, parse, readSidecarMeta, serialize, sidecarPath } from "@inplan/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli";

class Exit extends Error {
  constructor(readonly code: number | undefined) {
    super(`exit ${code}`);
  }
}

describe("sidecar commands (main)", () => {
  let ws: string;
  let out = "";
  let err = "";
  const spies: { mockRestore(): void }[] = [];
  const savedEnv = { ...process.env };

  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), "inplan-sidecar-cli-"));
    process.env.INPLAN_HOME = join(ws, ".home");
    process.env.INPLAN_SIDECAR_DIR = join(ws, ".sidecars");
    out = "";
    err = "";
    spies.push(
      vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, cb?: unknown) => {
        out += String(chunk);
        if (typeof cb === "function") (cb as () => void)();
        return true;
      }) as never),
      vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown, cb?: unknown) => {
        err += String(chunk);
        if (typeof cb === "function") (cb as () => void)();
        return true;
      }) as never),
      vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
        throw new Exit(code);
      }) as never),
    );
  });
  afterEach(() => {
    for (const s of spies.splice(0)) s.mockRestore();
    process.env = { ...savedEnv };
    rmSync(ws, { recursive: true, force: true });
  });

  const run = async (...args: string[]): Promise<number | undefined> => {
    process.argv = ["node", "inplan", ...args];
    try {
      await main();
      return 0;
    } catch (e) {
      if (e instanceof Exit) return e.code;
      throw e;
    }
  };

  it("review --src <url> with no file writes the URL's sidecar, and re-running keeps it", async () => {
    const url = "http://localhost:5173/settings?tab=2";
    expect(await run("review", "--src", url, "--root", ws)).toBe(0);
    const file = join(ws, ...sidecarPath({ kind: "url", url })!.split("/"));
    expect(JSON.parse(out)).toEqual({ status: "created", file, src: url });
    const text = readFileSync(file, "utf8");
    expect(readSidecarMeta(text)).toMatchObject({ source: url, access: "agent" });

    out = "";
    expect(await run("review", `--src=${url}`, "--root", ws)).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ status: "updated", file });
    expect(parse(readFileSync(file, "utf8")).comments).toEqual([]);
  });

  it("review with a named sidecar file creates it there", async () => {
    const file = join(ws, ".ap-plan", "web", "url_a.com_0123456789ab.inplan.md");
    expect(await run("review", file, "--src", "https://a.com/")).toBe(0);
    expect(readSidecarMeta(readFileSync(file, "utf8")).source).toBe("https://a.com/");
  });

  it("review still writes a named .review.html", async () => {
    const file = join(ws, "r", "a.review.html");
    expect(await run("review", file, "--src", "https://a.com/")).toBe(0);
    expect(readFileSync(file, "utf8")).toContain('data-inplan-src="https://a.com/"');
  });

  it("review without a file needs --src, and an http(s) one", async () => {
    expect(await run("review")).toBe(64);
    expect(err).toContain("usage: inplan review");
    err = "";
    expect(await run("review", "--src", "dist/index.html", "--root", ws)).toBe(64);
    expect(err).toContain("--src must be an http(s) URL");
  });

  it("migrate-reviews moves legacy documents and is idempotent", async () => {
    const url = "https://a.com/x";
    mkdirSync(join(ws, ".ap-plan", "reviews"), { recursive: true });
    const comments = [{ id: "cmt-aaaaaa", anchor: "doc" as const, text: "hi", author: "T <t@x>", date: "2026-12-01T00:00:00.000Z", resolved: false }];
    writeFileSync(join(ws, ".ap-plan", "reviews", "web-a.review.html"), serialize({ body: createReviewBody({ src: url }), comments }));

    expect(await run("migrate-reviews", "--root", ws)).toBe(0);
    const first = JSON.parse(out);
    expect(first).toMatchObject({ status: "migrated", root: ws, results: [{ from: ".ap-plan/reviews/web-a.review.html", status: "created", added: 1 }] });
    expect(parse(readFileSync(join(ws, ...sidecarPath({ kind: "url", url })!.split("/")), "utf8")).comments).toEqual(comments);

    out = "";
    expect(await run("migrate-reviews", "--root", ws, join(ws, ".ap-plan", "reviews", "web-a.review.html"))).toBe(0);
    expect(JSON.parse(out).results).toEqual([{ from: ".ap-plan/reviews/web-a.review.html", to: sidecarPath({ kind: "url", url }), status: "unchanged", added: 0 }]);
  });

  it("migrate-reviews reports a document it can't move", async () => {
    mkdirSync(join(ws, ".ap-plan", "reviews"), { recursive: true });
    writeFileSync(join(ws, ".ap-plan", "reviews", "broken.review.html"), "<html></html>");
    const exit = await run("migrate-reviews", "--root", ws);
    expect(exit).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ status: "partial", results: [{ status: "error" }] });
  });
});
