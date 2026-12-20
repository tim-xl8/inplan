// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Dispatch of the sidecar commands through main(): `inplan review --src <url>` with no file, and
// `inplan migrate-reviews`. Each test passes --root so nothing depends on this process's CWD.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReviewBody, parse, parseLog, readSidecarMeta, serialize, sidecarPath } from "@inplan/core";
import { docPaths } from "@inplan/core/node";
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
    process.env.INPLAN_APP_CMD = `${process.execPath} -e "0"`; // an "editor" that exits at once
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

  // `open` on a path that doesn't exist yet. --handoff keeps it from blocking for the human; --root is not a flag of
  // open, so the workspace is the one holding ws/.ap-plan.
  describe("open <file>.inplan.md", () => {
    const logTypes = (file: string): string[] => parseLog(readFileSync(docPaths(file).logPath, "utf8")).map((e) => e.type);

    it("creates a file's sidecar with its front matter; an agent (--model) opens it as agent only", async () => {
      mkdirSync(join(ws, ".ap-plan"));
      const file = join(ws, "docs", "a.md.inplan.md");
      expect(await run("open", file, "--handoff", "--model", "Opus 4.8")).toBe(0);
      expect(JSON.parse(out.trim().split("\n").at(-1)!)).toMatchObject({ status: "handed_off" });
      expect(readSidecarMeta(readFileSync(file, "utf8"))).toMatchObject({ source: "docs/a.md", access: "agent" });
      expect(parse(readFileSync(file, "utf8")).comments).toEqual([]);
    });

    it("a member's open (no --model) is shared", async () => {
      mkdirSync(join(ws, ".ap-plan"));
      const file = join(ws, "docs", "b.md.inplan.md");
      expect(await run("open", file, "--handoff")).toBe(0);
      expect(readSidecarMeta(readFileSync(file, "utf8"))).toMatchObject({ source: "docs/b.md", access: "shared" });
    });

    it("does not log an agent's first-draft marker for a sidecar, though it does for a plan", async () => {
      mkdirSync(join(ws, ".ap-plan"));
      const sidecar = join(ws, "docs", "a.md.inplan.md");
      await run("open", sidecar, "--handoff", "--model", "Opus 4.8");
      expect(logTypes(sidecar)).not.toContain("draft_pending");
      expect(logTypes(sidecar)).toContain("agent_revised"); // the handoff itself was logged

      const plan = join(ws, "new.plan.md");
      await run("open", plan, "--handoff", "--model", "Opus 4.8");
      expect(logTypes(plan)).toContain("draft_pending"); // the control: the same log does record it for a new plan
    });

    it("leaves an existing sidecar untouched, whatever it holds", async () => {
      mkdirSync(join(ws, ".ap-plan"));
      const file = join(ws, "docs", "c.md.inplan.md");
      const mine = '---\nsource: "docs/c.md"\naccess: review\ncreated: 2026-01-01T00:00:00.000Z\nnote: mine\n---\n\n<!--inplan v1\n[]\n-->\n';
      mkdirSync(join(ws, "docs"));
      writeFileSync(file, mine);
      expect(await run("open", file, "--handoff", "--model", "Opus 4.8")).toBe(0);
      expect(readFileSync(file, "utf8")).toBe(mine);
      expect(logTypes(file)).not.toContain("draft_pending");
    });

    it("refuses a web page's sidecar that does not exist yet (it needs its URL)", async () => {
      mkdirSync(join(ws, ".ap-plan", "web"), { recursive: true });
      const web = join(ws, ".ap-plan", "web", "url_a.com_0123456789ab.inplan.md");
      expect(await run("open", web, "--handoff")).toBe(64);
      expect(err).toContain("inplan review --src");
      expect(() => readFileSync(web)).toThrow();
    });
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
