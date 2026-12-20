// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pickPlugin, type HostRequest, type ResourceLocation, type TabContext, type TabState, type ViewerPlugin } from "@inplan/core";
import { WorkspaceShell } from "../src/workspace/WorkspaceShell";
import { MOD_KEY } from "../src/platform";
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

// The + at the end of the strip (the empty state has a button of the same name, so the strip's own is picked by class).
const newTabButton = () => document.querySelector<HTMLButtonElement>(".ap-ws-newtab")!;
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
    fireEvent.click(newTabButton());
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
    const plus = newTabButton();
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
    fireEvent.click(newTabButton());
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
    fireEvent.click(newTabButton());
    const input = screen.getByRole("combobox", { name: "Address" });
    fireEvent.change(input, { target: { value: "example.com/x" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(m.tabsMsg().tabs[0]).toMatchObject({ location: { kind: "url", url: "https://example.com/x" }, pluginId: "web", title: "example.com" });
  });

  it("closes on Esc when empty, and clears the field first when not", () => {
    mount();
    fireEvent.click(newTabButton());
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
    fireEvent.click(newTabButton());
    fireEvent.click(screen.getByRole("button", { name: "Close New tab" }));
    expect(tabs()).toHaveLength(0);
  });

  it("suggests plan.md and recent files as plain options, filtered by typing", async () => {
    const m = mount();
    fireEvent.click(newTabButton());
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
    fireEvent.click(newTabButton());
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(4));
    const input = screen.getByRole("combobox", { name: "Address" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(m.tabsMsg().tabs[0]).toMatchObject({ location: { kind: "file", path: "docs/a.md" } });
  });

  it("shows errors under the field and stays a new tab", () => {
    mount();
    fireEvent.click(newTabButton());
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
    fireEvent.click(newTabButton());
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

  describe("deleting a file", () => {
    const deletes = (m: Mounted) => m.requests().filter((r) => r.op === "file.delete");
    const openConfirm = () => {
      openMenu("a.md");
      fireEvent.click(screen.getByRole("menuitem", { name: "Delete file" }));
    };

    it("sends nothing until the member confirms: not on asking, not after Cancel, and exactly once on confirming", async () => {
      const m = mount({ answer: (r) => (r.op === "file.delete" ? null : undefined) }); // the host answers void
      open({ kind: "file", path: "docs/a.md" });
      openConfirm();
      expect(deletes(m)).toHaveLength(0);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(deletes(m)).toHaveLength(0);
      expect(menuLabels()).toContain("Delete file"); // back at the menu
      fireEvent.click(screen.getByRole("menuitem", { name: "Delete file" }));
      expect(deletes(m)).toHaveLength(0); // asking again sends nothing either
      fireEvent.click(screen.getByRole("button", { name: "Delete a.md" }));
      await waitFor(() => expect(tabs()).toHaveLength(0));
      expect(deletes(m)).toEqual([{ op: "file.delete", path: "docs/a.md" }]); // once: no double fire
    });

    it("is an alert dialog that says what is deleted, with the safe button first and focused", () => {
      mount();
      open({ kind: "file", path: "docs/a.md" });
      openConfirm();
      const dialog = screen.getByRole("alertdialog");
      expect(screen.queryByRole("menu")).toBeNull();
      expect(document.getElementById(dialog.getAttribute("aria-describedby")!)!.textContent).toBe("Delete a.md? This can't be undone.");
      expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)!.textContent).toBe("Delete file");
      const buttons = within(dialog).getAllByRole("button");
      expect(buttons.map((b) => b.textContent)).toEqual(["Cancel", "Delete a.md"]); // Cancel first; the destructive one names the file
      expect(document.activeElement).toBe(buttons[0]);
      fireEvent.keyDown(buttons[0]!, { key: "ArrowDown" });
      expect(document.activeElement).toBe(buttons[1]); // arrows still move between them
    });

    it("keeps the tab and says so when the host refuses", async () => {
      const m = mount();
      open({ kind: "file", path: "docs/a.md" });
      openConfirm();
      fireEvent.click(screen.getByRole("button", { name: "Delete a.md" }));
      const req = m.posted.find((x) => x.type === "inplan:request" && x.request.op === "file.delete");
      send({ type: "inplan:answer", id: req.id, ok: false, error: "read-only workspace" });
      await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("a.md wasn't deleted: read-only workspace"));
      expect(tabs()).toHaveLength(1);
      expect(screen.getByRole("alertdialog")).toBeTruthy(); // still asking, so it can be tried again or cancelled
    });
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
    expect(screen.queryByRole("button", { name: "Fit" })).toBeNull(); // no Fit: 100% is the tab's fit, so it would only repeat the percentage
    fireEvent.click(screen.getByRole("button", { name: "90%" }));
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

describe("WorkspaceShell: what a host may send", () => {
  const register = (plugin: unknown, origin?: string) => send({ type: "inplan:register-plugin", plugin }, origin);
  const GOOD = { id: "rw", urls: ["*"], score: 80, label: "Live browser" };

  it.each([
    ["access that is not a list", { ...GOOD, access: 5 }],
    ["access as a string (its characters would be read as modes)", { ...GOOD, access: "shared" }],
    ["access with an unknown mode", { ...GOOD, access: ["shared", "bogus"] }],
    ["access that is an object", { ...GOOD, access: { includes: true } }],
    ["a menu that is a string (its characters would be read as items)", { ...GOOD, menu: "xyz" }],
    ["a menu item without an id", { ...GOOD, menu: [{ label: "Stop" }] }],
    ["a menu item without a label", { ...GOOD, menu: [{ id: "stop" }] }],
    ["a menu item with a null in it", { ...GOOD, menu: [null] }],
    ["a menu item with an unknown tone", { ...GOOD, menu: [{ id: "a", label: "A", tone: "loud" }] }],
    ["an icon that is not a string", { ...GOOD, icon: 5 }],
    ["a score that is not finite", { ...GOOD, score: Number.POSITIVE_INFINITY }],
    ["a score that is NaN", { ...GOOD, score: Number.NaN }],
    ["no id", { urls: ["*"], score: 80, label: "x" }],
    ["urls that are not strings", { ...GOOD, urls: [1] }],
    ["nothing at all", null],
  ])("ignores a plugin with %s, and the shell keeps working", (_name, plugin) => {
    const m = mount({ builtins: [textPlugin()] });
    register(plugin);
    open({ kind: "url", url: "https://site.com/" });
    expect(m.tabsMsg().tabs[0]!.pluginId).toBeNull(); // nothing took it
    openMenu("site.com"); // the render path (access, menu) runs without throwing
    expect(screen.getByRole("menu")).toBeTruthy();
    register(GOOD); // and a valid one still registers
    expect(m.tabsMsg().tabs[0]!.pluginId).toBe("rw");
  });

  it("accepts a descriptor with every optional field well formed", () => {
    const m = mount({ builtins: [textPlugin()] });
    register({ ...GOOD, icon: "https://site.com/favicon.ico", access: ["shared", "review"], menu: [{ id: "a", label: "A", tone: "danger" }, { id: "b", label: "B", checked: true }] });
    open({ kind: "url", url: "https://site.com/" });
    expect(m.tabsMsg().tabs[0]!.pluginId).toBe("rw");
    openMenu("site.com");
    expect(menuLabels().slice(0, 2)).toEqual(["A", "✓B"]);
  });

  it("ignores register-plugin from another origin: a spoofed plugin does not take URL tabs", () => {
    const m = mount({ builtins: [textPlugin(), webPlugin()] });
    register({ id: "x", urls: ["*"], score: 999, label: "x" }, "https://evil.test");
    open({ kind: "url", url: "https://site.com/" });
    expect(m.tabsMsg().tabs[0]!.pluginId).toBe("web");
    register({ id: "x", urls: ["*"], score: 999, label: "x" }, "https://host.test.evil.test");
    register({ id: "x", urls: ["*"], score: 999, label: "x" }, "http://host.test"); // same host, other scheme
    expect(m.tabsMsg().tabs[0]!.pluginId).toBe("web");
    expect(m.tabsMsg().tabs).toHaveLength(1);
    register({ id: "x", urls: ["*"], score: 999, label: "x" }); // the real host's is taken: by tabs opened after it
    open({ kind: "url", url: "https://other.com/" });
    expect(m.tabsMsg().tabs[1]!.pluginId).toBe("x");
    expect(m.tabsMsg().tabs[0]!.pluginId).toBe("web"); // a tab that already has a viewer keeps it
  });

  it("ignores set-access from another origin: an agent-opened tab keeps its access", () => {
    const m = mount();
    open({ kind: "url", url: "https://agent.com/" }, "agent");
    const tab = m.tabsMsg().tabs[0]!;
    send({ type: "inplan:set-access", tabId: tab.id, access: "shared", by: "agent" }, "https://evil.test");
    send({ type: "inplan:set-access", tabId: tab.id, access: "review", by: "member" }, "https://evil.test");
    expect(m.tabsMsg().tabs[0]!.access).toBe("agent");
    send({ type: "inplan:set-access", tabId: tab.id, access: "shared", by: "agent" });
    expect(m.tabsMsg().tabs[0]!.access).toBe("shared");
  });

  it("ignores set-access for an unknown tab, an unknown `by`, or an unknown mode, without throwing", () => {
    const m = mount();
    open({ kind: "url", url: "https://agent.com/" }, "agent");
    const before = JSON.stringify(m.tabsMsg().tabs);
    const posts = m.posted.length;
    const tabId = m.tabsMsg().tabs[0]!.id;
    expect(() => {
      send({ type: "inplan:set-access", tabId: "tab-nope", access: "shared", by: "member" });
      send({ type: "inplan:set-access", tabId, access: "shared", by: "root" });
      send({ type: "inplan:set-access", tabId, access: "bogus", by: "member" });
      send({ type: "inplan:set-access", tabId, access: "bogus", by: "agent" });
      send({ type: "inplan:set-access", tabId, access: 5, by: "member" });
      send({ type: "inplan:set-access", tabId: 7, access: "shared", by: "member" });
      send({ type: "inplan:set-access", access: "shared", by: "member" });
    }).not.toThrow();
    expect(JSON.stringify(m.tabsMsg().tabs)).toBe(before);
    expect(m.posted.length).toBe(posts); // not even a tabs message: nothing changed
    expect(m.tabsMsg().tabs[0]!.access).toBe("agent");
  });

  it.each([
    ["a parent-directory path", "../x"],
    ["a path through a parent directory", "a/../../x"],
    ["an absolute path", "/etc/passwd"],
    ["a Windows drive path", "C:\\x"],
    ["a drive-relative path", "C:x"],
    ["a path with a backslash", "a\\b"],
    ["a path with an empty segment", "a//b"],
    ["a path with a dot segment", "a/./b"],
    ["a trailing slash", "a/"],
    ["a path with a control character", "a\u0000b"],
    ["an empty path", ""],
    ["a path that is not a string", 5],
  ])("ignores a host's inplan:open of %s", (_name, path) => {
    mount();
    send({ type: "inplan:open", location: { kind: "file", path }, opener: "member" });
    expect(tabs()).toHaveLength(0);
  });

  it("opens an ordinary workspace path from the host as the address field does", () => {
    const m = mount();
    send({ type: "inplan:open", location: { kind: "file", path: "docs/sub dir/a.md" }, opener: "member" });
    expect(m.tabsMsg().tabs[0]).toMatchObject({ location: { kind: "file", path: "docs/sub dir/a.md" } });
  });
});

describe("WorkspaceShell: busy while typing", () => {
  const root = () => document.querySelector<HTMLElement>(".ap-ws")!;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2026-12-20T10:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("keeps an auto open in the background for 2 s after a keypress, and selects it from then on", () => {
    mount();
    open({ kind: "file", path: "a.md" });
    expect(document.activeElement).not.toBeInstanceOf(HTMLInputElement); // typing by key, not by focus in a field
    fireEvent.keyDown(root(), { key: "x" });
    open({ kind: "file", path: "b.md" }, "agent", true);
    expect(tabs()).toHaveLength(2);
    expect(selectedTab()?.textContent).toContain("a.md");
    vi.advanceTimersByTime(1999); // still within the window
    open({ kind: "file", path: "c.md" }, "agent", true);
    expect(selectedTab()?.textContent).toContain("a.md");
    vi.advanceTimersByTime(1); // 2000 ms: no longer typing
    open({ kind: "file", path: "d.md" }, "agent", true);
    expect(selectedTab()?.textContent).toContain("d.md");
  });

  it("a key in the shell restarts the window", () => {
    mount();
    open({ kind: "file", path: "a.md" });
    fireEvent.keyDown(root(), { key: "x" });
    vi.advanceTimersByTime(1500);
    fireEvent.keyDown(root(), { key: "y" });
    vi.advanceTimersByTime(1500); // 3 s after the first key, 1.5 s after the last
    open({ kind: "file", path: "b.md" }, "agent", true);
    expect(selectedTab()?.textContent).toContain("a.md");
  });

  it("still selects the new tab when there is nothing selected to protect", () => {
    mount();
    fireEvent.keyDown(root(), { key: "x" }); // busy, with no tab open at all
    open({ kind: "file", path: "a.md" }, "agent", true);
    expect(tabs()).toHaveLength(1);
    expect(selectedTab()?.textContent).toContain("a.md");
  });

  it("an open that is not auto always selects, however recent the key", () => {
    mount();
    open({ kind: "file", path: "a.md" });
    fireEvent.keyDown(root(), { key: "x" });
    open({ kind: "file", path: "b.md" }, "agent");
    expect(selectedTab()?.textContent).toContain("b.md");
  });
});

describe("WorkspaceShell: what a menu action did", () => {
  const withClipboard = (value: unknown) => Object.defineProperty(navigator, "clipboard", { configurable: true, value });

  it("says when a plugin's menu action fails, in an alert after the menu has closed", async () => {
    const onMenu = vi.fn().mockRejectedValue(new Error("boom"));
    mount({ builtins: [textPlugin({ onMenu })] });
    open({ kind: "file", path: "a.md" });
    openMenu("a.md");
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Wrap lines" }));
    expect(screen.queryByRole("menu")).toBeNull();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("That didn't work: boom"));
  });

  it("says so when a menu action throws at once, or the host's answer is an error", async () => {
    const m = mount({ builtins: [textPlugin({ onMenu: vi.fn(() => { throw new Error("sync boom"); }) })], autoAnswer: false });
    open({ kind: "file", path: "docs/a.md" });
    openMenu("a.md");
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Wrap lines" }));
    expect(screen.getByRole("alert").textContent).toBe("That didn't work: sync boom");
    openMenu("a.md");
    fireEvent.click(screen.getByRole("menuitem", { name: "Download" }));
    const req = m.posted.find((x) => x.type === "inplan:request" && x.request.op === "file.download");
    send({ type: "inplan:answer", id: req.id, ok: false, error: "offline" });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("That didn't work: offline"));
  });

  it("says so when a host request times out (30 s by default)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      mount({ autoAnswer: false });
      open({ kind: "file", path: "docs/a.md" });
      openMenu("a.md");
      fireEvent.click(screen.getByRole("menuitem", { name: "Download" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_001);
      });
      expect(screen.getByRole("alert").textContent).toBe("That didn't work: No answer to file.download in time.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("says nothing when an action works, and confirms a copy with a status that goes away", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const writeText = vi.fn(() => Promise.resolve());
      withClipboard({ writeText });
      const m = mount({ answer: (r) => (r.op === "file.download" ? null : undefined) });
      open({ kind: "file", path: "docs/a.md" });
      openMenu("a.md");
      fireEvent.click(screen.getByRole("menuitem", { name: "Download" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(m.requests()).toContainEqual({ op: "file.download", path: "docs/a.md" });
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("status")).toBeNull();
      openMenu("a.md");
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy path" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(writeText).toHaveBeenCalledWith("docs/a.md");
      expect(screen.getByRole("status").textContent).toBe("Path copied to the clipboard.");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2501);
      });
      expect(screen.queryByRole("status")).toBeNull();
      open({ kind: "url", url: "https://a.com/x" });
      openMenu("a.com");
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy link" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("status").textContent).toBe("Link copied to the clipboard.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("says so when the clipboard isn't available or refuses, instead of doing nothing", async () => {
    withClipboard(undefined);
    mount();
    open({ kind: "file", path: "docs/a.md" });
    openMenu("a.md");
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy path" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("That didn't work: Copying isn't available here."));
    withClipboard({ writeText: vi.fn(() => Promise.reject(new Error("denied by the browser"))) });
    openMenu("a.md");
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy path" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("That didn't work: denied by the browser"));
    expect(screen.queryByRole("status")).toBeNull(); // never "copied" for a copy that failed
  });

  it("keeps a failure up long enough to read (8 s), then clears it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      mount({ builtins: [textPlugin({ onMenu: vi.fn().mockRejectedValue(new Error("boom")) })] });
      open({ kind: "file", path: "a.md" });
      openMenu("a.md");
      fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Wrap lines" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(7999);
      });
      expect(screen.getByRole("alert")).toBeTruthy();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2);
      });
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("WorkspaceShell: where the menu opens", () => {
  const rect = (r: Partial<DOMRect>) => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}), ...r }) as DOMRect;
  let anchor = rect({});
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("ap-ws-tab-menu") ? anchor : rect({});
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("ap-ws-menu") ? 260 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("ap-ws-menu") ? 400 : 0;
    });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 800 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 600 });
  });
  const menuBox = () => screen.getByRole("menu").style;

  it("opens under the button with its right edges aligned", () => {
    anchor = rect({ top: 40, bottom: 60, right: 500 });
    mount();
    open({ kind: "file", path: "a.md" });
    openMenu("a.md");
    expect([menuBox().left, menuBox().top, menuBox().maxHeight]).toEqual(["240px", "64px", "532px"]);
  });

  it("stays inside the viewport near the right edge", () => {
    anchor = rect({ top: 40, bottom: 60, right: 790 });
    mount();
    open({ kind: "file", path: "a.md" });
    openMenu("a.md");
    expect(menuBox().left).toBe("530px");
    cleanup();
    anchor = rect({ top: 40, bottom: 60, right: 1200 }); // the anchor itself is past the edge (a narrow panel)
    mount();
    open({ kind: "file", path: "a.md" });
    openMenu("a.md");
    expect(menuBox().left).toBe("536px"); // viewport 800 - menu 260 - 4
    cleanup();
    anchor = rect({ top: 40, bottom: 60, right: 100 }); // near the left edge
    mount();
    open({ kind: "file", path: "a.md" });
    openMenu("a.md");
    expect(menuBox().left).toBe("4px");
  });

  it("opens above the button, scrolling inside the room left, when there is no room below", () => {
    anchor = rect({ top: 530, bottom: 550, right: 500 });
    mount();
    open({ kind: "file", path: "a.md" });
    openMenu("a.md");
    expect([menuBox().top, menuBox().maxHeight]).toEqual(["126px", "522px"]); // 530 - 4 - 400
    cleanup();
    anchor = rect({ top: 150, bottom: 170, right: 500 }); // little room either way: the larger side, scrolling
    mount();
    open({ kind: "file", path: "a.md" });
    openMenu("a.md");
    expect(menuBox().top).toBe("174px");
    expect(menuBox().maxHeight).toBe("422px");
  });

  it("closes when the window is resized or anything outside the menu scrolls, because the button has moved", () => {
    anchor = rect({ top: 40, bottom: 60, right: 500 });
    mount();
    open({ kind: "file", path: "a.md" });
    openMenu("a.md");
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(screen.queryByRole("menu")).toBeNull();
    openMenu("a.md");
    act(() => {
      document.querySelector(".ap-ws-strip")!.dispatchEvent(new Event("scroll"));
    });
    expect(screen.queryByRole("menu")).toBeNull();
    openMenu("a.md");
    act(() => {
      screen.getByRole("menu").dispatchEvent(new Event("scroll")); // the menu's own scrolling is fine
    });
    expect(screen.getByRole("menu")).toBeTruthy();
  });
});

describe("WorkspaceShell: a web tab's sidecar path", () => {
  it("is kept when another change to the tabs follows it (it is written through the same list as every change)", async () => {
    const m = mount();
    open({ kind: "url", url: "https://a.com/x?y=1" });
    const ctx = contexts.values().next().value as TabContext;
    await waitFor(() => expect(m.tabsMsg().tabs[0]!.sidecar).toMatch(/^\.ap-plan\/web\/url_a\.com_[0-9a-f]{12}\.inplan\.md$/));
    const sidecar = m.tabsMsg().tabs[0]!.sidecar;
    act(() => ctx.setTitle("A page")); // a change made from the shell's own list, after the sidecar arrived
    expect(m.tabsMsg().tabs[0]).toMatchObject({ title: "A page", sidecar });
    open({ kind: "file", path: "b.md" });
    expect(m.tabsMsg().tabs[0]!.sidecar).toBe(sidecar);
  });

  it("survives a change made in the same instant the sidecar arrives, before React has rendered it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {}); // updates made outside act()
    let release!: (digest: ArrayBuffer) => void;
    vi.spyOn(globalThis.crypto.subtle, "digest").mockImplementation(() => new Promise<ArrayBuffer>((r) => (release = r)));
    const m = mount();
    open({ kind: "url", url: "https://a.com/x" });
    const ctx = contexts.values().next().value as TabContext;
    release(new Uint8Array(32).fill(0xab).buffer); // the hash is ready: the sidecar fill runs in the microtasks that follow
    for (let i = 0; i < 12; i++) await Promise.resolve(); // ...and so does this change, before any render (a macrotask) could re-sync
    ctx.setTitle("A page");
    await waitFor(() => expect(m.tabsMsg().tabs[0]!.title).toBe("A page"));
    expect(m.tabsMsg().tabs[0]!.sidecar).toBe(".ap-plan/web/url_a.com_abababababab.inplan.md"); // the title change did not write the sidecar away
  });

  it("does not land on a tab that was navigated elsewhere meanwhile", async () => {
    const m = mount();
    fireEvent.click(newTabButton());
    const input = screen.getByRole("combobox", { name: "Address" });
    fireEvent.change(input, { target: { value: "https://a.com/x" } });
    fireEvent.keyDown(input, { key: "Enter" }); // starts the async fill for a.com/x
    const id = m.tabsMsg().selected!;
    open({ kind: "file", path: "b.md" });
    await waitFor(() => expect(m.tabsMsg().tabs.find((t) => t.id === id)!.sidecar).toMatch(/url_a\.com_/));
    expect(m.tabsMsg().tabs.find((t) => t.location.kind === "file")!.sidecar).toBe("b.md.inplan.md");
  });
});

describe("WorkspaceShell: the strip's controls and labels", () => {
  it("shows an empty state with a button that opens a new tab", () => {
    mount();
    expect(tabs()).toHaveLength(0);
    const empty = document.querySelector(".ap-ws-empty")!;
    expect(empty.textContent).toContain("Use the New tab button");
    expect(empty.textContent).not.toContain("Press +");
    const button = within(empty as HTMLElement).getByRole("button", { name: "New tab" });
    expect(button.querySelector("svg")).toBeTruthy();
    fireEvent.click(button);
    expect(tabs()).toHaveLength(1);
    expect(document.querySelector(".ap-ws-empty")).toBeNull();
  });

  it("draws + as an icon, not a text glyph, and shows the platform's shortcut key in its tooltip", () => {
    mount();
    const plus = newTabButton();
    expect(plus.querySelector("svg")).toBeTruthy();
    expect(plus.textContent).toBe("");
    expect(plus.getAttribute("title")).toBe(`New tab (${MOD_KEY}+T)`);
    expect(["⌘", "Ctrl"]).toContain(MOD_KEY);
  });

  it("labels the comment count for none, one and many", () => {
    mount();
    open({ kind: "file", path: "a.md" });
    const ctx = contexts.values().next().value as TabContext;
    act(() => ctx.startedCommenting());
    const count = () => document.querySelector(".ap-ws-count")!.textContent;
    expect(count()).toBe("No comments");
    act(() => ctx.setCommentCount(1));
    expect(count()).toBe("1 comment");
    act(() => ctx.setCommentCount(2));
    expect(count()).toBe("2 comments");
    act(() => ctx.setCommentCount(0));
    expect(count()).toBe("No comments");
  });
});
