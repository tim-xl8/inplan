// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pickPlugin, type HostRequest, type ResourceLocation, type TabContext, type TabState, type ViewerPlugin } from "@inplan/core";
import { WorkspaceShell } from "../src/workspace/WorkspaceShell";
import { defaultBuiltins, imagePlugin, markdownPlugin } from "../src/workspace/plugins";

const ORIGIN = "https://host.test";

// ---------- fixtures ----------

const contexts = new Map<string, TabContext>();

function textPlugin(over: Partial<ViewerPlugin> = {}): ViewerPlugin {
  return {
    id: "text",
    match: (l) => (l.kind === "file" && /\.(txt|md)$/.test(l.path) ? 50 : 0),
    render(host, ctx) {
      contexts.set(ctx.tab.id, ctx);
      host.textContent = `view:${ctx.tab.location.kind === "file" ? ctx.tab.location.path : ""}`;
      return { dispose: () => host.replaceChildren() };
    },
    menu: () => [{ id: "wrap", label: "Wrap lines", checked: false }],
    onMenu: vi.fn(),
    ...over,
  };
}

function webPlugin(over: Partial<ViewerPlugin> = {}): ViewerPlugin {
  return {
    id: "web",
    match: (l) => (l.kind === "url" ? 10 : 0),
    access: ["shared", "agent", "user", "review"],
    render(host, ctx) {
      contexts.set(ctx.tab.id, ctx);
      host.textContent = `web:${ctx.tab.location.kind === "url" ? ctx.tab.location.url : ""}`;
      return { dispose: () => host.replaceChildren() };
    },
    ...over,
  };
}

interface Mounted {
  posted: any[];
  requests: () => HostRequest[];
  tabsMsg: () => { tabs: TabState[]; selected: string | null };
}

function mount(opts: { builtins?: ViewerPlugin[]; answer?: (r: HostRequest) => unknown; autoAnswer?: boolean } = {}): Mounted {
  const posted: any[] = [];
  const answer = opts.answer ?? ((r: HostRequest) => (r.op === "files.recent" ? { paths: ["docs/a.md", "notes/todo.txt", "img/logo.png"] } : undefined));
  const hostWindow = {
    postMessage: vi.fn((m: any) => {
      posted.push(m);
      if (m.type === "inplan:request" && opts.autoAnswer !== false) {
        const value = answer(m.request);
        if (value !== undefined) queueMicrotask(() => send({ type: "inplan:answer", id: m.id, ok: true, value }));
      }
    }),
  } as unknown as Window;
  render(<WorkspaceShell hostOrigin={ORIGIN} hostWindow={hostWindow} builtins={opts.builtins ?? [textPlugin(), webPlugin()]} />);
  return {
    posted,
    requests: () => posted.filter((m) => m.type === "inplan:request").map((m) => m.request),
    tabsMsg: () => [...posted].reverse().find((m) => m.type === "inplan:tabs"),
  };
}

function send(data: unknown, origin = ORIGIN): void {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { origin, data }));
  });
}

const open = (location: ResourceLocation, opener: "member" | "agent" = "member", auto?: boolean) =>
  send({ type: "inplan:open", location, opener, ...(auto ? { auto } : {}) });

const tabs = () => screen.queryAllByRole("tab");
const selectedTab = () => tabs().find((t) => t.getAttribute("aria-selected") === "true");
const openMenu = (title: string) => fireEvent.click(screen.getByRole("button", { name: `Tab menu for ${title}` }));
const menuLabels = () => Array.from(screen.getByRole("menu").querySelectorAll("[role^=menuitem]"), (el) => el.textContent?.trim());

beforeEach(() => {
  contexts.clear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ---------- tests ----------

describe("WorkspaceShell: bridge", () => {
  it("posts inplan:ready on mount and inplan:tabs after a change", () => {
    const m = mount();
    expect(m.posted[0]).toEqual({ type: "inplan:ready", version: 1 });
    open({ kind: "file", path: "a.md" });
    const last = m.tabsMsg();
    expect(last.tabs).toHaveLength(1);
    expect(last.tabs[0]).toMatchObject({ location: { kind: "file", path: "a.md" }, title: "a.md", pluginId: "text", access: "shared", opener: "member", sidecar: "a.md.inplan.md" });
    expect(last.selected).toBe(last.tabs[0]!.id);
  });

  it("ignores host messages from any other origin", () => {
    mount();
    send({ type: "inplan:open", location: { kind: "file", path: "a.md" }, opener: "member" }, "https://evil.test");
    expect(tabs()).toHaveLength(0);
  });

  it("ignores malformed open messages", () => {
    mount();
    send({ type: "inplan:open", location: { kind: "url", url: "javascript:alert(1)" }, opener: "member" });
    send({ type: "inplan:open", location: { kind: "file" }, opener: "member" });
    expect(tabs()).toHaveLength(0);
  });

  it("selects the tab already showing a location instead of opening it twice", () => {
    const m = mount();
    open({ kind: "file", path: "a.md" });
    open({ kind: "file", path: "b.md" });
    open({ kind: "file", path: "a.md" });
    expect(tabs()).toHaveLength(2);
    expect(selectedTab()?.textContent).toContain("a.md");
    expect(m.tabsMsg().tabs).toHaveLength(2);
  });

  it("routes a plugin's host request through the bridge and resolves with the answer", async () => {
    const m = mount({ answer: (r) => (r.op === "file.read" ? { url: "blob:x" } : undefined) });
    open({ kind: "file", path: "a.md" });
    const ctx = contexts.values().next().value as TabContext;
    await expect(ctx.host({ op: "file.read", path: "a.md" })).resolves.toEqual({ url: "blob:x" });
    expect(m.requests()).toContainEqual({ op: "file.read", path: "a.md" });
  });

  it("holds an auto open in the background while the member is typing in the shell", () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: "New tab" }));
    const input = screen.getByRole("combobox", { name: "Address" });
    expect(document.activeElement).toBe(input);
    open({ kind: "file", path: "a.md" }, "member", true);
    expect(tabs()).toHaveLength(2);
    expect(selectedTab()?.textContent).toContain("New tab");
    // Without auto it switches.
    open({ kind: "file", path: "b.md" }, "member");
    expect(selectedTab()?.textContent).toContain("b.md");
  });

  it("switches to an auto-opened tab when the member isn't busy in the shell", () => {
    mount();
    open({ kind: "file", path: "a.md" });
    open({ kind: "file", path: "b.md" }, "agent", true);
    expect(selectedTab()?.textContent).toContain("b.md");
  });
});

describe("WorkspaceShell: tab strip", () => {
  let width = 0;
  beforeEach(() => {
    const proto = HTMLElement.prototype;
    const original = Object.getOwnPropertyDescriptor(proto, "clientWidth");
    vi.spyOn(proto, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("ap-ws-strip") ? width : (original?.get?.call(this) ?? 0);
    });
  });

  it("gives tabs equal widths clamped to 72..220 and marks narrow tabs", () => {
    width = 1032; // 1000 px for tabs after the + button
    mount();
    for (const p of ["a.md", "b.md", "c.md"]) open({ kind: "file", path: p });
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(tabs().map((t) => t.style.width)).toEqual(["220px", "220px", "220px"]);
    width = 632; // 600 / 4 = 150
    open({ kind: "file", path: "d.md" });
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(tabs().every((t) => t.style.width === "150px")).toBe(true);
    expect(tabs()[0]!.className).not.toContain("ap-ws-tab--narrow");
    width = 332; // 300 / 4 = 75 (> 72) and narrow
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(tabs()[0]!.style.width).toBe("75px");
    expect(tabs()[0]!.className).toContain("ap-ws-tab--narrow");
    width = 132; // 25 -> clamped to 72, the strip scrolls
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(tabs()[0]!.style.width).toBe("72px");
  });

  it("puts + right after the last tab, sticky at the strip's end", () => {
    mount();
    open({ kind: "file", path: "a.md" });
    open({ kind: "file", path: "b.md" });
    const plus = screen.getByRole("button", { name: "New tab" });
    const tablist = screen.getByRole("tablist");
    expect(plus.previousElementSibling).toBe(tablist);
    expect(tablist.lastElementChild).toBe(tabs()[1]);
    expect(plus.parentElement?.className).toBe("ap-ws-strip");
    expect(plus.style.position).toBe("sticky");
    expect(plus.style.right).toBe("0px");
  });

  it("scrolls the selected tab into view", () => {
    const spy = vi.fn();
    (HTMLElement.prototype as any).scrollIntoView = spy;
    mount();
    open({ kind: "file", path: "a.md" });
    open({ kind: "file", path: "b.md" });
    spy.mockClear();
    fireEvent.click(tabs()[0]!);
    expect(spy).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
    expect(spy.mock.contexts.at(-1)).toBe(tabs()[0]);
  });

  it("uses ARIA tablist/tab/tabpanel with one tabpanel per tab", () => {
    mount();
    open({ kind: "file", path: "a.md" });
    open({ kind: "file", path: "b.md" });
    const [a, b] = tabs();
    expect(b!.getAttribute("aria-selected")).toBe("true");
    expect(b!.tabIndex).toBe(0);
    expect(a!.tabIndex).toBe(-1);
    const panel = document.getElementById(b!.getAttribute("aria-controls")!)!;
    expect(panel.getAttribute("role")).toBe("tabpanel");
    expect(panel.hidden).toBe(false);
    expect(panel.textContent).toBe("view:b.md");
    expect(document.getElementById(a!.getAttribute("aria-controls")!)!.hidden).toBe(true);
  });

  it("closes a tab with × and selects its neighbour", () => {
    mount();
    for (const p of ["a.md", "b.md", "c.md"]) open({ kind: "file", path: p });
    fireEvent.click(tabs()[1]!);
    fireEvent.click(screen.getByRole("button", { name: "Close b.md" }));
    expect(tabs().map((t) => t.textContent)).toEqual([expect.stringContaining("a.md"), expect.stringContaining("c.md")]);
    expect(selectedTab()?.textContent).toContain("c.md");
  });
});

describe("WorkspaceShell: keyboard", () => {
  it("moves with arrows, Home and End, and closes with Delete", () => {
    mount();
    for (const p of ["a.md", "b.md", "c.md"]) open({ kind: "file", path: p });
    fireEvent.keyDown(selectedTab()!, { key: "ArrowRight" }); // wraps from c to a
    expect(selectedTab()?.textContent).toContain("a.md");
    fireEvent.keyDown(selectedTab()!, { key: "ArrowLeft" });
    expect(selectedTab()?.textContent).toContain("c.md");
    fireEvent.keyDown(selectedTab()!, { key: "Home" });
    expect(selectedTab()?.textContent).toContain("a.md");
    fireEvent.keyDown(selectedTab()!, { key: "End" });
    expect(selectedTab()?.textContent).toContain("c.md");
    fireEvent.keyDown(selectedTab()!, { key: "Delete" });
    expect(tabs()).toHaveLength(2);
    expect(selectedTab()?.textContent).toContain("b.md");
  });

  it("opens a new tab with Ctrl/⌘+T and closes the selected one with Ctrl/⌘+W", () => {
    mount();
    open({ kind: "file", path: "a.md" });
    fireEvent.keyDown(selectedTab()!, { key: "t", ctrlKey: true });
    expect(tabs()).toHaveLength(2);
    expect(selectedTab()?.textContent).toContain("New tab");
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "w", metaKey: true });
    expect(tabs()).toHaveLength(1);
    expect(selectedTab()?.textContent).toContain("a.md");
  });

  it("leaves shortcuts outside the shell alone", () => {
    mount();
    fireEvent.keyDown(document.body, { key: "t", ctrlKey: true });
    expect(tabs()).toHaveLength(0);
  });
});

describe("WorkspaceShell: new tab", () => {
  it("is a real tab with a focused address field, opening the location in the same tab on Enter", () => {
    const m = mount();
    fireEvent.click(screen.getByRole("button", { name: "New tab" }));
    expect(selectedTab()?.textContent).toContain("New tab");
    const id = m.tabsMsg().selected;
    const input = screen.getByRole("combobox", { name: "Address" });
    expect(document.activeElement).toBe(input);
    expect(screen.queryByRole("button", { name: /^Open/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    fireEvent.change(input, { target: { value: "docs/a.md" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(tabs()).toHaveLength(1);
    expect(m.tabsMsg().selected).toBe(id);
    expect(m.tabsMsg().tabs[0]).toMatchObject({ id, location: { kind: "file", path: "docs/a.md" }, title: "a.md", opener: "member", access: "shared" });
    expect(screen.getByRole("tabpanel").textContent).toBe("view:docs/a.md");
  });

  it("opens web addresses with the URL plugin", () => {
    const m = mount();
    fireEvent.click(screen.getByRole("button", { name: "New tab" }));
    const input = screen.getByRole("combobox", { name: "Address" });
    fireEvent.change(input, { target: { value: "example.com/x" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(m.tabsMsg().tabs[0]).toMatchObject({ location: { kind: "url", url: "https://example.com/x" }, pluginId: "web", title: "example.com" });
  });

  it("closes on Esc when empty, and clears the field first when not", () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: "New tab" }));
    const input = screen.getByRole("combobox", { name: "Address" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "abc" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("");
    expect(tabs()).toHaveLength(1);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(tabs()).toHaveLength(0);
  });

  it("closes with × too", () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: "New tab" }));
    fireEvent.click(screen.getByRole("button", { name: "Close New tab" }));
    expect(tabs()).toHaveLength(0);
  });

  it("suggests plan.md and recent files as plain options, filtered by typing", async () => {
    const m = mount();
    fireEvent.click(screen.getByRole("button", { name: "New tab" }));
    expect(m.requests()).toContainEqual({ op: "files.recent" });
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(4));
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["plan.md", "docs/a.md", "notes/todo.txt", "img/logo.png"]);
    expect(screen.getAllByRole("option").every((o) => o.tagName === "LI")).toBe(true);
    const input = screen.getByRole("combobox", { name: "Address" });
    fireEvent.change(input, { target: { value: "TODO" } });
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["notes/todo.txt"]);
    fireEvent.click(screen.getByRole("option", { name: "notes/todo.txt" }));
    expect(m.tabsMsg().tabs[0]).toMatchObject({ location: { kind: "file", path: "notes/todo.txt" } });
  });

  it("picks a highlighted suggestion with the arrow keys and Enter", async () => {
    const m = mount();
    fireEvent.click(screen.getByRole("button", { name: "New tab" }));
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(4));
    const input = screen.getByRole("combobox", { name: "Address" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(m.tabsMsg().tabs[0]).toMatchObject({ location: { kind: "file", path: "docs/a.md" } });
  });

  it("shows errors under the field and stays a new tab", () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: "New tab" }));
    const input = screen.getByRole("combobox", { name: "Address" });
    fireEvent.change(input, { target: { value: "../etc/passwd" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("alert").textContent).toBe("That path is outside the workspace.");
    fireEvent.change(input, { target: { value: "report.docx" } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("alert").textContent).toBe("No viewer can show report.docx yet.");
    expect(selectedTab()?.textContent).toContain("New tab");
  });

  it("switches to a tab already showing the address and drops the new tab", () => {
    mount();
    open({ kind: "file", path: "a.md" });
    fireEvent.click(screen.getByRole("button", { name: "New tab" }));
    const input = screen.getByRole("combobox", { name: "Address" });
    fireEvent.change(input, { target: { value: "a.md" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(tabs()).toHaveLength(1);
    expect(selectedTab()?.textContent).toContain("a.md");
  });
});

describe("WorkspaceShell: tab menu", () => {
  it("shows plugin items, the common items, Show toolbar and Delete file for a workspace file (no Access group)", () => {
    const plugin = textPlugin();
    mount({ builtins: [plugin, webPlugin()] });
    open({ kind: "file", path: "docs/a.md" });
    openMenu("a.md");
    expect(menuLabels()).toEqual(["Wrap lines", "Download", "Copy path", "Reload", "Close", "Show toolbar", "Delete file"]);
    expect(within(screen.getByRole("menu")).queryByRole("group", { name: "Access" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Wrap lines" }));
    expect(plugin.onMenu).toHaveBeenCalledWith("wrap", expect.objectContaining({ zoom: 1 }));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("shows Copy link and the Access group with hints for a web tab, and no Download or Delete", () => {
    mount();
    open({ kind: "url", url: "https://a.com/x" });
    openMenu("a.com");
    expect(menuLabels()).toEqual([
      "Copy link",
      "Reload",
      "Close",
      "Show toolbar",
      "●SharedYou and the agent can both change it", // ● marks the current mode (aria-checked carries it for AT)
      "Agent onlyThe agent works; you watch and comment",
      "User onlyYou drive; the agent can look, not act",
      "ReviewYou comment; the agent can't change it",
    ]);
    const group = screen.getByRole("group", { name: "Access" });
    expect(within(group).getAllByRole("menuitemradio")).toHaveLength(4);
    expect(within(group).getByRole("menuitemradio", { name: /^Shared/ }).getAttribute("aria-checked")).toBe("true");
  });

  it("copies the path or link", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    mount();
    open({ kind: "file", path: "docs/a.md" });
    openMenu("a.md");
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy path" }));
    expect(writeText).toHaveBeenCalledWith("docs/a.md");
    open({ kind: "url", url: "https://a.com/x" });
    openMenu("a.com");
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy link" }));
    expect(writeText).toHaveBeenLastCalledWith("https://a.com/x");
  });

  it("downloads through the host", () => {
    const m = mount({ answer: (r) => (r.op === "file.download" ? null : undefined) });
    open({ kind: "file", path: "docs/a.md" });
    openMenu("a.md");
    fireEvent.click(screen.getByRole("menuitem", { name: "Download" }));
    expect(m.requests()).toContainEqual({ op: "file.download", path: "docs/a.md" });
  });

  it("reloads by rendering the plugin again", () => {
    const render = vi.fn((host: HTMLElement) => {
      host.textContent = "x";
      return { dispose: () => {} };
    });
    mount({ builtins: [textPlugin({ render })] });
    open({ kind: "file", path: "a.md" });
    expect(render).toHaveBeenCalledTimes(1);
    openMenu("a.md");
    fireEvent.click(screen.getByRole("menuitem", { name: "Reload" }));
    expect(render).toHaveBeenCalledTimes(2);
  });

  it("asks before deleting a file, then deletes it through the host and closes the tab", async () => {
    const m = mount({ answer: (r) => (r.op === "file.delete" ? null : undefined) });
    open({ kind: "file", path: "docs/a.md" });
    openMenu("a.md");
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete file" }));
    expect(m.requests().some((r) => r.op === "file.delete")).toBe(false);
    expect(screen.getByRole("menu").textContent).toContain("Delete a.md? This can't be undone.");
    fireEvent.click(screen.getByRole("menuitem", { name: "Cancel" }));
    expect(menuLabels()).toContain("Delete file");
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete file" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(m.requests()).toContainEqual({ op: "file.delete", path: "docs/a.md" });
    // The host answers null (void); answers with value undefined aren't auto-sent, so answer by hand.
    const req = m.posted.find((x) => x.type === "inplan:request" && x.request.op === "file.delete");
    send({ type: "inplan:answer", id: req.id, ok: true });
    await waitFor(() => expect(tabs()).toHaveLength(0));
  });

  it("keeps the tab and says so when the delete fails", async () => {
    const m = mount();
    open({ kind: "file", path: "docs/a.md" });
    openMenu("a.md");
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete file" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    const req = m.posted.find((x) => x.type === "inplan:request" && x.request.op === "file.delete");
    send({ type: "inplan:answer", id: req.id, ok: false, error: "read-only workspace" });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("a.md wasn't deleted: read-only workspace"));
    expect(tabs()).toHaveLength(1);
  });

  it("closes from the menu, and on Escape", () => {
    mount();
    open({ kind: "file", path: "a.md" });
    openMenu("a.md");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    openMenu("a.md");
    fireEvent.click(screen.getByRole("menuitem", { name: "Close" }));
    expect(tabs()).toHaveLength(0);
  });
});

describe("WorkspaceShell: Access", () => {
  it("defaults member-opened tabs to Shared (no badge) and agent-opened ones to Agent only (badge)", () => {
    const m = mount();
    open({ kind: "url", url: "https://a.com/" }, "member");
    open({ kind: "url", url: "https://b.com/" }, "agent");
    expect(m.tabsMsg().tabs.map((t) => t.access)).toEqual(["shared", "agent"]);
    expect(tabs()[0]!.querySelector(".ap-ws-badge")).toBeNull();
    expect(tabs()[1]!.querySelector(".ap-ws-badge")?.textContent).toBe("Agent");
  });

  it("lets the member change Access from the menu, with a badge when it isn't Shared", () => {
    const m = mount();
    open({ kind: "url", url: "https://a.com/" });
    openMenu("a.com");
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^Review/ }));
    expect(m.tabsMsg().tabs[0]!.access).toBe("review");
    expect(tabs()[0]!.querySelector(".ap-ws-badge")?.textContent).toBe("Review");
    openMenu("a.com");
    expect(screen.getByRole("menuitemradio", { name: /^Review/ }).getAttribute("aria-checked")).toBe("true");
  });

  it("accepts inplan:set-access from the agent only to widen its own tab to Shared", () => {
    const m = mount();
    open({ kind: "url", url: "https://agent.com/" }, "agent");
    open({ kind: "url", url: "https://member.com/" }, "member");
    const [agentTab, memberTab] = m.tabsMsg().tabs;
    const setAccess = (tabId: string, access: string, by: string) => send({ type: "inplan:set-access", tabId, access, by });
    const accessOf = (id: string) => m.tabsMsg().tabs.find((t) => t.id === id)!.access;

    setAccess(agentTab!.id, "review", "agent");
    expect(accessOf(agentTab!.id)).toBe("agent");
    setAccess(memberTab!.id, "agent", "agent");
    expect(accessOf(memberTab!.id)).toBe("shared");
    setAccess(agentTab!.id, "shared", "agent");
    expect(accessOf(agentTab!.id)).toBe("shared");
    setAccess(agentTab!.id, "agent", "agent"); // no narrowing back
    expect(accessOf(agentTab!.id)).toBe("shared");
    setAccess(memberTab!.id, "user", "member"); // the member may, from the host too
    expect(accessOf(memberTab!.id)).toBe("user");
  });

  it("ignores Access changes for plugins that declare none", () => {
    const m = mount();
    open({ kind: "file", path: "a.md" }, "agent");
    const tab = m.tabsMsg().tabs[0]!;
    expect(tab.access).toBe("agent");
    expect(tabs()[0]!.querySelector(".ap-ws-badge")).toBeNull();
    send({ type: "inplan:set-access", tabId: tab.id, access: "shared", by: "agent" });
    expect(m.tabsMsg().tabs[0]!.access).toBe("agent");
  });
});

describe("WorkspaceShell: toolbar", () => {
  it("is hidden by default and shown by Show toolbar, for every tab", () => {
    mount();
    open({ kind: "file", path: "a.md" });
    open({ kind: "file", path: "b.md" });
    expect(screen.queryByRole("toolbar")).toBeNull();
    openMenu("b.md");
    expect(screen.getByRole("menuitemcheckbox", { name: "Show toolbar" }).getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Show toolbar" }));
    expect(screen.getByRole("toolbar")).toBeTruthy();
    fireEvent.click(tabs()[0]!);
    expect(screen.getByRole("toolbar")).toBeTruthy();
    openMenu("a.md");
    expect(screen.getByRole("menuitemcheckbox", { name: "Show toolbar" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Show toolbar" }));
    expect(screen.queryByRole("toolbar")).toBeNull();
  });

  it("appears when a plugin says the member started commenting", () => {
    mount();
    open({ kind: "file", path: "a.md" });
    act(() => contexts.values().next().value!.startedCommenting());
    expect(screen.getByRole("toolbar")).toBeTruthy();
  });

  it("drives the tab's zoom and tells the plugin", () => {
    mount();
    open({ kind: "file", path: "a.md" });
    const ctx = contexts.values().next().value as TabContext;
    const changed = vi.fn();
    ctx.onChange(changed);
    act(() => ctx.startedCommenting());
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(ctx.zoom).toBe(1.1);
    expect(changed).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "110%" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    expect(ctx.zoom).toBe(0.9);
    fireEvent.click(screen.getByRole("button", { name: "Fit" }));
    expect(ctx.zoom).toBe(1);
  });

  it("shows the comment count, opening the plugin's comments when it has a panel", () => {
    const openComments = vi.fn();
    mount({ builtins: [textPlugin({ openComments })] });
    open({ kind: "file", path: "a.md" });
    const ctx = contexts.values().next().value as TabContext;
    act(() => {
      ctx.setCommentCount(3);
      ctx.startedCommenting();
    });
    fireEvent.click(screen.getByRole("button", { name: "3 comments" }));
    expect(openComments).toHaveBeenCalledWith(ctx);
  });

  it("finds through the plugin when it can", () => {
    const find = vi.fn();
    mount({ builtins: [textPlugin({ find })] });
    open({ kind: "file", path: "a.md" });
    act(() => contexts.values().next().value!.startedCommenting());
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    const box = screen.getByRole("searchbox", { name: "Find in this tab" });
    fireEvent.change(box, { target: { value: "needle" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(find).toHaveBeenCalledWith("needle", expect.anything());
  });

  it("posts inplan:send-to-agent for the selected tab", () => {
    const m = mount();
    open({ kind: "file", path: "a.md" });
    act(() => contexts.values().next().value!.startedCommenting());
    fireEvent.click(screen.getByRole("button", { name: "Send to agent" }));
    expect(m.posted).toContainEqual({ type: "inplan:send-to-agent", tabId: m.tabsMsg().selected });
  });

  it("follows a plugin's setTitle", () => {
    const m = mount();
    open({ kind: "url", url: "https://a.com/" });
    act(() => contexts.values().next().value!.setTitle("A page"));
    expect(selectedTab()?.textContent).toContain("A page");
    expect(m.tabsMsg().tabs[0]!.title).toBe("A page");
  });
});

describe("WorkspaceShell: plugins", () => {
  it("picks among builtins by score", () => {
    const low = textPlugin({ id: "low", match: (l) => (l.kind === "file" ? 5 : 0) });
    const high = textPlugin({ id: "high", match: (l) => (l.kind === "file" ? 70 : 0) });
    const m = mount({ builtins: [high, low] });
    open({ kind: "file", path: "a.txt" });
    expect(m.tabsMsg().tabs[0]!.pluginId).toBe("high");
  });

  it("lets a registered host plugin take URLs and frames the view the host supplies", async () => {
    // about:blank keeps happy-dom from fetching the frame over the network.
    const m = mount({ answer: (r) => (r.op === "browser.view" ? { url: "about:blank" } : r.op === "plugin.menu" ? null : undefined) });
    send({
      type: "inplan:register-plugin",
      plugin: { id: "radiowright", urls: ["*"], score: 80, label: "Live browser", access: ["shared", "agent", "user", "review"], menu: [{ id: "stop", label: "Stop browser" }] },
    });
    open({ kind: "url", url: "https://site.com/" });
    expect(m.tabsMsg().tabs[0]!.pluginId).toBe("radiowright");
    expect(m.requests()).toContainEqual({ op: "browser.view", url: "https://site.com/" });
    await waitFor(() => expect(document.querySelector("iframe.ap-ws-frame")?.getAttribute("src")).toBe("about:blank"));
    openMenu("site.com");
    expect(menuLabels()?.[0]).toBe("Stop browser");
    fireEvent.click(screen.getByRole("menuitem", { name: "Stop browser" }));
    expect(m.requests()).toContainEqual({ op: "plugin.menu", pluginId: "radiowright", itemId: "stop", tabId: m.tabsMsg().tabs[0]!.id });
  });

  it("shows the host's notice when it has no frame for the page", async () => {
    mount({ answer: (r) => (r.op === "browser.view" ? { url: null, notice: "The live browser is starting." } : undefined) });
    send({ type: "inplan:register-plugin", plugin: { id: "rw", urls: ["*"], score: 80, label: "Live browser" } });
    open({ kind: "url", url: "https://site.com/" });
    await waitFor(() => expect(screen.getByRole("tabpanel").textContent).toBe("The live browser is starting."));
  });

  it("gives a tab nothing could show to a plugin registered later", () => {
    const m = mount({ builtins: [textPlugin()] });
    open({ kind: "url", url: "https://site.com/" });
    expect(m.tabsMsg().tabs[0]!.pluginId).toBeNull();
    expect(screen.getByRole("tabpanel").textContent).toContain("No viewer can show this yet");
    send({ type: "inplan:register-plugin", plugin: { id: "rw", urls: ["https://site.com"], score: 80, label: "Live browser" } });
    expect(m.tabsMsg().tabs[0]!.pluginId).toBe("rw");
  });

  it("ignores malformed plugin descriptors", () => {
    const m = mount({ builtins: [textPlugin()] });
    send({ type: "inplan:register-plugin", plugin: { id: "rw", urls: "*", score: 80, label: "x" } });
    open({ kind: "url", url: "https://site.com/" });
    expect(m.tabsMsg().tabs[0]!.pluginId).toBeNull();
  });

  it("fills a web tab's sidecar path from the URL hash", async () => {
    const m = mount();
    open({ kind: "url", url: "https://a.com/x?y=1" });
    await waitFor(() => expect(m.tabsMsg().tabs[0]!.sidecar).toMatch(/^\.ap-plan\/web\/url_a\.com_[0-9a-f]{12}\.inplan\.md$/));
  });

  it("routes default builtins by type", () => {
    const id = (l: ResourceLocation) => pickPlugin(l, defaultBuiltins)?.id ?? null;
    expect(id({ kind: "plan" })).toBe("markdown");
    expect(id({ kind: "file", path: "docs/notes.md" })).toBe("markdown");
    expect(id({ kind: "file", path: "a/logo.PNG" })).toBe("image");
    expect(id({ kind: "file", path: "x.svg" })).toBe("image");
    expect(id({ kind: "file", path: "report.html" })).toBe("html");
    expect(id({ kind: "file", path: "paper.pdf" })).toBe("pdf");
    expect(id({ kind: "file", path: "deck.pptx" })).toBeNull(); // the office plugin joins later
    expect(id({ kind: "url", url: "https://a.com/" })).toBeNull(); // the host's radiowright takes web pages
  });

  it("renders other Markdown read-only, without front matter and with raw HTML escaped", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("---\nurl: x\n---\n# Title\n\n<script>bad()</script>\n"));
    mount({ builtins: [markdownPlugin], answer: (r) => (r.op === "file.read" ? { url: "https://files.test/notes.md" } : undefined) });
    open({ kind: "file", path: "docs/notes.md" });
    await waitFor(() => expect(screen.getByRole("heading", { name: "Title" })).toBeTruthy());
    const panel = screen.getByRole("tabpanel");
    expect(panel.querySelector("script")).toBeNull();
    expect(panel.textContent).not.toContain("url: x");
    expect(panel.querySelector("[contenteditable]")).toBeNull();
  });

  it("says plainly when plan.md can't open because no editor host is connected", () => {
    mount({ builtins: [markdownPlugin] });
    open({ kind: "plan" });
    expect(screen.getByRole("alert").textContent).toContain("plan.md can't open here");
  });

  it("renders an image from the host's file.read URL", async () => {
    mount({ builtins: [imagePlugin], answer: (r) => (r.op === "file.read" ? { url: "https://files.test/logo.png" } : undefined) });
    open({ kind: "file", path: "img/logo.png" });
    await waitFor(() => expect(screen.getByRole("img", { name: "logo.png" }).getAttribute("src")).toBe("https://files.test/logo.png"));
  });
});
