// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The workspace's built-in viewer plugins, driven directly (no shell): what each frame is allowed to do, how zoom
// reaches it, what loading and failing look like (and that they follow the shell's translator), and what a
// disposed tab leaves behind.

import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Disposable, HostPluginDescriptor, HostRequest, ResourceLocation, TabContext, TabState, ViewerPlugin } from "@inplan/core";
import { htmlPlugin, hostPlugin, iconSrc, imagePlugin, markdownPlugin, pdfPlugin, setPluginTranslator } from "../src/workspace/plugins";

function makeCtx(location: ResourceLocation, answer: (r: HostRequest) => unknown, zoom = 1) {
  const listeners = new Set<() => void>();
  const tab: TabState = { id: "t1", location, title: location.kind === "file" ? location.path.split("/").pop()! : "tab", pluginId: null, access: "shared", opener: "member", sidecar: null };
  const requests: HostRequest[] = [];
  const ctx = {
    tab,
    zoom,
    requests,
    listeners,
    host: vi.fn(async (r: HostRequest) => {
      requests.push(r);
      const value = await answer(r);
      if (value instanceof Error) throw value;
      return value;
    }) as unknown as TabContext["host"],
    setTitle: vi.fn(),
    startedCommenting: vi.fn(),
    setCommentCount: vi.fn(),
    onChange(l: () => void): Disposable {
      listeners.add(l);
      return { dispose: () => listeners.delete(l) };
    },
    setZoom(z: number) {
      ctx.zoom = z;
      [...listeners].forEach((l) => l());
    },
  };
  return ctx;
}
const file = (path: string): ResourceLocation => ({ kind: "file", path });
const readsAs = (url: string) => (r: HostRequest) => (r.op === "file.read" ? { url } : undefined);

let host: HTMLElement;
const frameIn = async () => {
  await waitFor(() => expect(host.querySelector("iframe.ap-ws-frame")).not.toBeNull());
  return host.querySelector<HTMLIFrameElement>("iframe.ap-ws-frame")!;
};
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(() => {
  host.remove();
  setPluginTranslator(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("html plugin", () => {
  it("frames the file in a sandbox that runs its scripts in an opaque origin, never the workspace's", async () => {
    const ctx = makeCtx(file("docs/page.html"), readsAs("about:blank"));
    htmlPlugin.render(host, ctx);
    const frame = await frameIn();
    const tokens = frame.getAttribute("sandbox")!.split(/\s+/);
    expect(tokens).toEqual(["allow-scripts", "allow-popups", "allow-popups-to-escape-sandbox"]);
    expect(tokens).not.toContain("allow-same-origin");
    expect(tokens).not.toContain("allow-top-navigation");
    expect(tokens).not.toContain("allow-forms");
    expect(frame.getAttribute("src")).toBe("about:blank");
    expect(frame.title).toBe("page.html");
    expect(ctx.requests).toEqual([{ op: "file.read", path: "docs/page.html" }]);
  });

  it("scales the frame with the toolbar zoom and clears it again at 100%", async () => {
    const ctx = makeCtx(file("a.html"), readsAs("about:blank"), 1.5);
    htmlPlugin.render(host, ctx);
    const frame = await frameIn();
    expect(frame.style.transform).toBe("scale(1.5)");
    expect(frame.style.transformOrigin).toBe("0 0");
    expect(frame.style.width).toMatch(/^66\.66/);
    expect(frame.style.height).toBe(frame.style.width);
    ctx.setZoom(2);
    expect([frame.style.transform, frame.style.width, frame.style.height]).toEqual(["scale(2)", "50%", "50%"]);
    ctx.setZoom(1); // back to exactly 100%: nothing left over
    expect([frame.style.transform, frame.style.width, frame.style.height]).toEqual(["", "", ""]);
  });

  it("stops following the zoom once disposed", async () => {
    const ctx = makeCtx(file("a.html"), readsAs("about:blank"));
    const d = htmlPlugin.render(host, ctx);
    const frame = await frameIn();
    expect(ctx.listeners.size).toBe(1);
    d.dispose();
    expect(ctx.listeners.size).toBe(0);
    expect(host.childNodes.length).toBe(0);
    ctx.setZoom(3);
    expect(frame.style.transform).toBe("");
  });
});

describe("pdf and host frames", () => {
  it("frames a PDF for the browser's own viewer: no sandbox (it would block that viewer) and no zoom of its own", async () => {
    const ctx = makeCtx(file("paper.pdf"), readsAs("about:blank"));
    pdfPlugin.render(host, ctx);
    const frame = await frameIn();
    expect(frame.getAttribute("sandbox")).toBeNull(); // so neither allow-scripts nor allow-same-origin is ever granted here
    expect(frame.getAttribute("allow")).toBeNull();
    expect(frame.getAttribute("src")).toBe("about:blank");
    expect(ctx.listeners.size).toBe(0); // the viewer brings its own zoom
  });

  it("frames the host's browser view without scripts of ours: only the permissions a live browser needs", async () => {
    const desc: HostPluginDescriptor = { id: "rw", urls: ["*"], score: 80, label: "Live browser" };
    const plugin = hostPlugin(desc);
    const ctx = makeCtx({ kind: "url", url: "https://site.com/" }, (r) => (r.op === "browser.view" ? { url: "about:blank" } : undefined));
    plugin.render(host, ctx);
    const frame = await frameIn();
    expect(frame.getAttribute("sandbox")).toBeNull();
    expect(frame.getAttribute("allow")).toBe("clipboard-read; clipboard-write; fullscreen");
    expect(ctx.requests).toEqual([{ op: "browser.view", url: "https://site.com/" }]);
  });

  it("puts the host's notice above its frame when it gives both", async () => {
    const plugin = hostPlugin({ id: "rw", urls: ["*"], score: 80, label: "Live browser" });
    plugin.render(host, makeCtx({ kind: "url", url: "https://site.com/" }, () => ({ url: "about:blank", notice: "The agent is driving." })));
    await frameIn();
    expect(host.firstElementChild?.textContent).toBe("The agent is driving.");
    expect(host.querySelectorAll("iframe")).toHaveLength(1);
  });
});

describe("loading and failing", () => {
  it("shows a spinner with a status while loading", () => {
    htmlPlugin.render(host, makeCtx(file("a.html"), () => new Promise(() => {})));
    const status = host.querySelector('[role="status"]')!;
    expect(status.textContent).toContain("Loading…");
    expect(status.querySelector(".ap-spinner-sm")).toBeTruthy();
    expect(status.querySelector(".ap-spinner-sm")!.getAttribute("aria-hidden")).toBe("true");
  });

  it("says what failed and why, offers Retry and a Reload hint, and Retry tries again", async () => {
    let calls = 0;
    const ctx = makeCtx(file("docs/a.html"), (r) => {
      if (r.op !== "file.read") return undefined;
      return ++calls === 1 ? new Error("The host is busy.") : { url: "about:blank" };
    });
    htmlPlugin.render(host, ctx);
    const alert = await waitFor(() => {
      const el = host.querySelector('[role="alert"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(alert.textContent).toContain("a.html couldn't be shown. The host is busy. Try Retry, or Reload in the tab menu.");
    const retry = alert.querySelector<HTMLButtonElement>("button")!;
    expect(retry.textContent).toBe("Retry");
    fireEvent.click(retry);
    expect(host.querySelector('[role="status"]')).toBeTruthy(); // loading again
    await frameIn();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(calls).toBe(2);
  });

  it("explains a tab with no file, and an unreadable Markdown file", async () => {
    htmlPlugin.render(host, makeCtx({ kind: "url", url: "https://a.com/" }, () => undefined));
    await waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("This tab has no file to read."));
    const md = document.createElement("div");
    document.body.append(md);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 404 })));
    markdownPlugin.render(md, makeCtx(file("docs/notes.md"), readsAs("https://files.test/notes.md")));
    await waitFor(() => expect(md.querySelector('[role="alert"]')?.textContent).toContain("The file couldn't be read (404)."));
    md.remove();
  });

  it("says the host gave no URL for the file", async () => {
    htmlPlugin.render(host, makeCtx(file("a.html"), () => ({})));
    await waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("The file couldn't be opened."));
  });

  it("drops a result that arrives after dispose: no frame, no notice", async () => {
    let release!: (v: unknown) => void;
    const ctx = makeCtx(file("a.html"), () => new Promise((r) => (release = r)));
    const d = htmlPlugin.render(host, ctx);
    d.dispose();
    release({ url: "about:blank" });
    await vi.waitFor(() => expect(ctx.host).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(host.childNodes.length).toBe(0);
    expect(ctx.listeners.size).toBe(0);
  });

  it("drops a failure that arrives after dispose", async () => {
    let fail!: (e: unknown) => void;
    const ctx = makeCtx(file("a.html"), () => new Promise((_r, rej) => (fail = rej)));
    const d = htmlPlugin.render(host, ctx);
    d.dispose();
    fail(new Error("late"));
    await new Promise((r) => setTimeout(r, 0));
    expect(host.childNodes.length).toBe(0);
  });

  it("does not offer Retry on a notice that isn't a failure, or on one the shell handles", () => {
    const plugin = hostPlugin({ id: "rw", urls: ["*"], score: 80, label: "Live browser" });
    plugin.render(host, makeCtx(file("a.md"), () => undefined)); // not a URL
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Live browser opens web pages only.");
    expect(host.querySelector("button")).toBeNull();
  });
});

describe("the shell's translator reaches the plugins", () => {
  it("renders loading, failures and Retry through it, and back to English once it is removed", async () => {
    setPluginTranslator((key, vars) => `<${key}${vars ? ":" + JSON.stringify(vars) : ""}>`);
    const ctx = makeCtx(file("a.html"), () => new Error("why"));
    htmlPlugin.render(host, ctx);
    expect(host.querySelector('[role="status"]')!.textContent).toContain("<ws.loading>");
    const alert = await waitFor(() => {
      const el = host.querySelector('[role="alert"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(alert.textContent).toContain('<ws.err.couldntShow:{"title":"a.html","reason":"why"}>');
    expect(alert.querySelector("button")!.textContent).toBe("<ws.retry>");
    setPluginTranslator(null);
    const again = document.createElement("div");
    htmlPlugin.render(again, makeCtx(file("a.html"), () => new Promise(() => {})));
    expect(again.textContent).toContain("Loading…");
  });

  it("translates the host plugin's messages and the plan editor's", () => {
    setPluginTranslator((key, vars) => `<${key}${vars ? ":" + JSON.stringify(vars) : ""}>`);
    hostPlugin({ id: "rw", urls: ["*"], score: 80, label: "Live" }).render(host, makeCtx(file("a.md"), () => undefined));
    expect(host.textContent).toBe('<ws.err.webOnly:{"label":"Live"}>');
    const plan = document.createElement("div");
    markdownPlugin.render(plan, makeCtx({ kind: "plan" }, () => undefined));
    expect(plan.textContent).toBe("<ws.err.planUnavailable>");
  });

  it("translates 'can't show this page right now' for a host plugin with no frame", async () => {
    setPluginTranslator((key, vars) => `<${key}${vars ? ":" + JSON.stringify(vars) : ""}>`);
    hostPlugin({ id: "rw", urls: ["*"], score: 80, label: "Live" }).render(host, makeCtx({ kind: "url", url: "https://a.com/" }, () => ({ url: null })));
    await waitFor(() => expect(host.textContent).toContain('<ws.err.cantShowNow:{"label":"Live"}>'));
  });
});

describe("images and icons", () => {
  it("fits an image to the tab at 100% and scales it from there", async () => {
    const ctx = makeCtx(file("logo.png"), readsAs("about:blank"), 2);
    imagePlugin.render(host, ctx);
    const img = await waitFor(() => {
      const el = host.querySelector("img");
      expect(el).not.toBeNull();
      return el!;
    });
    expect([img.style.maxWidth, img.style.width]).toEqual(["none", "200%"]);
    ctx.setZoom(1);
    expect([img.style.maxWidth, img.style.width]).toEqual(["100%", ""]);
  });

  it.each([
    ['<svg viewBox="0 0 1 1"></svg>', /^data:image\/svg\+xml;charset=utf-8,/],
    ["  <SVG></SVG>", /^data:image\/svg\+xml/],
    ["https://site.com/favicon.ico", /^https:\/\/site\.com\/favicon\.ico$/],
    ["data:image/png;base64,AAAA", /^data:image\/png/],
  ])("turns %j into an <img> source", (icon, expected) => {
    expect(iconSrc(icon)).toMatch(expected);
  });

  it.each(["javascript:alert(1)", "data:text/html,<script>1</script>", "ftp://a.test/x.png", "/relative.png", "", undefined])("never makes %j an <img> source", (icon) => {
    expect(iconSrc(icon as string | undefined)).toBeNull();
  });
});

// A plugin that takes the shell's translator must stay a plain ViewerPlugin: nothing here needs more than the contract.
describe("the plugins are plain ViewerPlugins", () => {
  it.each<[string, ViewerPlugin]>([["markdown", markdownPlugin], ["image", imagePlugin], ["html", htmlPlugin], ["pdf", pdfPlugin]])("%s", (id, plugin) => {
    expect(plugin.id).toBe(id);
    expect(typeof plugin.match).toBe("function");
    expect(typeof plugin.render).toBe("function");
  });
});
