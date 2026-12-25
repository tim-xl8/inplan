// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { setApiOverride, type Api, type ViewMode } from "../src/api";
import { useHostView } from "../src/viewMode";

afterEach(() => { cleanup(); setApiOverride(null); });
const Probe = () => <output>{String(useHostView())}</output>;
const seen = () => screen.getByRole("status").textContent;

it("follows the host's control until it is gone", () => {
  let view: ViewMode = "read";
  const subs = new Set<() => void>();
  setApiOverride({ viewMode: { get: () => view, subscribe: (cb: () => void) => { subs.add(cb); return () => subs.delete(cb); } } } as unknown as Api);
  const { unmount } = render(<Probe />);
  expect(seen()).toBe("read");
  act(() => { view = "source"; subs.forEach((cb) => cb()); });
  expect(seen()).toBe("source");
  unmount();
  expect(subs.size).toBe(0);
});

it("is null where the host has none", () => {
  setApiOverride({} as Api);
  render(<Probe />);
  expect(seen()).toBe("null");
});
