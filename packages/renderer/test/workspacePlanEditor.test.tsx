// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The plan tab mounts the full editor (AppRoot) on demand: loaded by a dynamic import, rendered in its own React
// root, unmounted after the current render pass. Two races live there: a tab closed before the import resolves must
// mount nothing, and closing a mounted one must unmount it without React's "unmount while rendering" warning.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Disposable, TabContext, TabState } from "@inplan/core";

const gate = vi.hoisted(() => {
  let release!: () => void;
  const promise = new Promise<void>((r) => {
    release = r;
  });
  return { promise, release, mounted: vi.fn(), unmounted: vi.fn() };
});

// The editor is stood in for by a tiny component; its module only resolves once the test lets it.
vi.mock("../src/App", async () => {
  await gate.promise;
  const React = await import("react");
  return {
    AppRoot: function AppRoot() {
      React.useEffect(() => {
        gate.mounted();
        return () => gate.unmounted();
      }, []);
      return React.createElement("div", { "data-testid": "plan-app" }, "plan editor");
    },
  };
});
vi.mock("../src/api", async (orig) => ({ ...(await orig<typeof import("../src/api")>()), realHostApi: vi.fn(() => ({})) }));

import { realHostApi } from "../src/api";
import { WorkspaceShell } from "../src/workspace/WorkspaceShell";
import { markdownPlugin } from "../src/workspace/plugins";

const planCtx = (): TabContext => {
  const tab: TabState = { id: "plan", location: { kind: "plan" }, title: "plan.md", pluginId: "markdown", access: "shared", opener: "member", sidecar: null };
  return {
    tab,
    zoom: 1,
    host: vi.fn() as unknown as TabContext["host"],
    setTitle: vi.fn(),
    startedCommenting: vi.fn(),
    setCommentCount: vi.fn(),
    onChange: (): Disposable => ({ dispose: () => {} }),
  };
};
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

afterEach(() => {
  cleanup();
  gate.mounted.mockClear();
  gate.unmounted.mockClear();
  vi.restoreAllMocks();
  vi.mocked(realHostApi).mockImplementation(() => ({}) as ReturnType<typeof realHostApi>);
});

describe("the plan editor mount", () => {
  // First: the module is still gated here, which is the "before the import resolves" case.
  it("mounts nothing when the tab is closed before the editor has loaded, and warns about nothing", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const host = document.createElement("div");
    document.body.append(host);
    const d = markdownPlugin.render(host, planCtx());
    expect(host.querySelector(".ap-ws-plan")).toBeTruthy(); // the mount point is there, the editor is not yet
    expect(screen.queryByTestId("plan-app")).toBeNull();
    d.dispose();
    expect(host.childNodes.length).toBe(0);
    gate.release(); // the import now resolves, after the tab is gone
    await flush();
    expect(gate.mounted).not.toHaveBeenCalled();
    expect(host.childNodes.length).toBe(0);
    expect(error.mock.calls.filter((c) => /unmount|while rendering/i.test(String(c[0])))).toEqual([]);
    host.remove();
  });

  it("renders the editor into the tab, and closing the tab unmounts it after the render pass", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const host = document.createElement("div");
    document.body.append(host);
    const d = markdownPlugin.render(host, planCtx());
    await waitFor(() => expect(host.querySelector('[data-testid="plan-app"]')?.textContent).toBe("plan editor"));
    expect(gate.mounted).toHaveBeenCalledTimes(1);
    expect(gate.unmounted).not.toHaveBeenCalled();
    d.dispose();
    expect(host.childNodes.length).toBe(0); // the tab's content goes at once
    await waitFor(() => expect(gate.unmounted).toHaveBeenCalledTimes(1)); // the React root a microtask later
    d.dispose(); // a second dispose is harmless
    await flush();
    expect(gate.unmounted).toHaveBeenCalledTimes(1);
    expect(error.mock.calls.filter((c) => /unmount|while rendering/i.test(String(c[0])))).toEqual([]);
    host.remove();
  });

  it("treats a host api that throws as no editor connected", () => {
    vi.mocked(realHostApi).mockImplementationOnce(() => {
      throw new Error("no api here");
    });
    const host = document.createElement("div");
    markdownPlugin.render(host, planCtx());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("plan.md can't open here: the editor isn't connected to this workspace.");
    expect(host.querySelector(".ap-ws-plan")).toBeNull();
    expect(gate.mounted).not.toHaveBeenCalled();
  });

  it("works through the shell: opening plan.md shows the editor, closing the tab unmounts it", async () => {
    const hostWindow = { postMessage: vi.fn() } as unknown as Window;
    render(<WorkspaceShell hostOrigin="https://host.test" hostWindow={hostWindow} builtins={[markdownPlugin]} />);
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { origin: "https://host.test", data: { type: "inplan:open", location: { kind: "plan" }, opener: "member" } }));
    });
    await waitFor(() => expect(screen.getByTestId("plan-app")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Close plan.md" }));
    expect(screen.queryByTestId("plan-app")).toBeNull();
    await waitFor(() => expect(gate.unmounted).toHaveBeenCalledTimes(1));
  });

  it("reloading the plan tab mounts a fresh editor and unmounts the old one", async () => {
    const hostWindow = { postMessage: vi.fn() } as unknown as Window;
    render(<WorkspaceShell hostOrigin="https://host.test" hostWindow={hostWindow} builtins={[markdownPlugin]} />);
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { origin: "https://host.test", data: { type: "inplan:open", location: { kind: "plan" }, opener: "member" } }));
    });
    await waitFor(() => expect(gate.mounted).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Tab menu for plan.md" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Reload" }));
    await waitFor(() => expect(gate.mounted).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(gate.unmounted).toHaveBeenCalledTimes(1));
    expect(screen.getAllByTestId("plan-app")).toHaveLength(1);
  });
});
