// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `--handoff` through the real CLI: `open`/`wait` print one `handed_off` status and exit, instead
// of blocking for the human; cloud targets refuse the flag. (waitCycle's handoff behaviour itself is
// covered in handoff.test.ts.)

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { localWaitOptions, scrubAgentEnv } from "../src/cli";
import { agentTurnFrom, parseLog } from "@inplan/core";
import { appendLog, docPaths, writeStatus } from "@inplan/core/node";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
// An "editor" that exits at once: a host that shows the document itself has no window to keep alive.
const NOTIFY_ONLY_EDITOR = `${process.execPath} -e "0"`;

// These spawn the BUILT CLI (CI builds before testing). Fail with the fix, not a confusing status.
beforeAll(() => {
  if (!existsSync(CLI)) throw new Error(`${CLI} is missing — run \`npm run build -w @inplan/cli\` first`);
});

let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "inplan-handoff-cli-"));
  env = { ...scrubAgentEnv(process.env), INPLAN_HOME: home, INPLAN_SIDECAR_DIR: join(home, "sidecars"), INPLAN_APP_CMD: NOTIFY_ONLY_EDITOR, CI: "1" };
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const run = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8", timeout: 15_000 });

function logPath(): string {
  const root = join(home, "sidecars");
  const [key] = readdirSync(root);
  return join(root, key!, "log.jsonl");
}
const logEntries = () => parseLog(readFileSync(logPath(), "utf8"));
const logTypes = (): string[] => logEntries().map((e) => e.type);

describe("inplan --handoff", () => {
  it("wait --handoff answers the human's turn: an editor opened afterwards is not locked", () => {
    const doc = join(home, "turn.plan.md");
    writeFileSync(doc, "# Plan\n\nBody.\n\n<!--inplan\n[]\n-->\n");
    expect(run(["wait", doc, "--handoff"]).status).toBe(0);
    appendLog(logPath(), { actor: "user", type: "turn_ended", payload: { bytes: 30 } }); // the human's Finish turn
    expect(agentTurnFrom(logEntries())).toBe(true); // an editor opened now opens locked
    expect(run(["wait", doc, "--handoff"]).status).toBe(0); // the agent's turn ends here
    expect(agentTurnFrom(logEntries())).toBe(false);
  });

  it("open --handoff creates the document, logs the turn marker and exits", () => {
    const doc = join(home, "new.plan.md");
    const r = run(["open", doc, "--handoff", "--model", "Opus 4.8"]);
    expect(r.status).toBe(0);
    expect(existsSync(doc)).toBe(true);
    const lines = r.stdout.trim().split("\n");
    expect(lines).toHaveLength(1); // stdout is the protocol channel: exactly one object
    expect(JSON.parse(lines[0]!)).toMatchObject({ status: "handed_off", closed: false });
    expect(logTypes()).toEqual(expect.arrayContaining(["draft_pending", "agent_revised"]));
  });

  it("wait --handoff exits on an existing document without any human action", () => {
    const doc = join(home, "plan.plan.md");
    writeFileSync(doc, "# Plan\n\nBody.\n\n<!--inplan\n[]\n-->\n");
    const r = run(["wait", doc, "--handoff"]);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout.trim())).toMatchObject({ status: "handed_off" });
    expect(logTypes().at(-1)).toBe("agent_revised");
  });

  it("the usage text lists --handoff for both open and wait", () => {
    const usage = run([]).stderr + run([]).stdout;
    expect(usage).toMatch(/inplan open .*\[--handoff\]/);
    expect(usage).toMatch(/inplan wait .*\[--handoff\]/);
  });

  it("open --handoff on an existing document keeps its content, logs the turn marker and exits", () => {
    const doc = join(home, "existing.plan.md");
    const body = "# Plan\n\nAlready here.\n\n<!--inplan\n[]\n-->\n";
    writeFileSync(doc, body);
    const r = run(["open", doc, "--handoff"]);
    expect(r.status).toBe(0);
    expect(r.stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(r.stdout.trim())).toMatchObject({ status: "handed_off", closed: false });
    expect(readFileSync(doc, "utf8")).toBe(body);
    expect(logTypes().at(-1)).toBe("agent_revised");
  });

  it("a blocking open/wait keeps the live fill; only a handoff drops it", () => {
    expect(localWaitOptions(false)).toEqual({ liveFill: true });
    expect(localWaitOptions(true)).toEqual({ handoff: true });
  });

  it("--handoff only applies to open and wait: signal ignores it and signals as usual", () => {
    const doc = join(home, "sig.plan.md");
    writeFileSync(doc, "# Plan\n\nBody.\n\n<!--inplan\n[]\n-->\n");
    const r = run(["signal", doc, "--done", "--handoff"]);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout.trim())).toEqual({ status: "signaled" });
    expect(r.stdout).not.toContain("handed_off");
    const types = logTypes();
    expect(types).toContain("agent_done_suggested");
    expect(types).not.toContain("agent_revised"); // no turn marker: the agent's turn was not ended
  });

  it("--handoff is not a flag of review or comment: they run as usual and never report handed_off", () => {
    const review = join(home, "r.review.html");
    const made = run(["review", review, "--src", "http://localhost:8000/a.html", "--handoff"]);
    expect(made.status, made.stderr).toBe(0);
    expect(JSON.parse(made.stdout.trim())).toMatchObject({ status: "created" });

    const doc = join(home, "c.plan.md");
    writeFileSync(doc, "# Plan\n\nBody.\n\n<!--inplan\n[]\n-->\n");
    const commented = run(["comment", doc, "--doc", "--text", "A note.", "--handoff"]);
    expect(commented.status, commented.stderr).toBe(0);
    expect(commented.stdout).not.toContain("handed_off");
    expect(readFileSync(doc, "utf8")).toContain("A note.");
  });

  it("refuses --handoff on a local file that was promoted to the cloud", () => {
    const doc = join(home, "promoted.plan.md");
    writeFileSync(doc, "# Plan\n\nBody.\n\n<!--inplan\n[]\n-->\n");
    // Promote it the way `inplan promote` records it; routeFor only reads status.json.
    const prev = process.env.INPLAN_SIDECAR_DIR;
    process.env.INPLAN_SIDECAR_DIR = env.INPLAN_SIDECAR_DIR;
    let p: ReturnType<typeof docPaths>;
    try {
      p = docPaths(doc);
      writeStatus(p.statusPath, { location: "cloud", cloudDocId: "doc-123", originalPath: doc });
    } finally {
      if (prev === undefined) delete process.env.INPLAN_SIDECAR_DIR;
      else process.env.INPLAN_SIDECAR_DIR = prev;
    }
    const r = run(["wait", doc, "--handoff"]);
    expect(r.status).toBe(64);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("--handoff works on local documents only");
    const log = existsSync(p.logPath) ? parseLog(readFileSync(p.logPath, "utf8")).map((e) => e.type) : [];
    expect(log).not.toContain("agent_revised");
  });

  it("refuses --handoff on a cloud document", () => {
    const r = run(["wait", "--remote", "doc-123", "--handoff"]);
    expect(r.status).toBe(64);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("--handoff works on local documents only");
  });
});
