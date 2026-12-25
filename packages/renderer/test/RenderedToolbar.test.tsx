// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RenderedToolbar } from "../src/RenderedMarkdown";

afterEach(cleanup);
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

describe("the buttons over the page", () => {
  it("wait for a block to be open, and say what to do", () => {
    const run = vi.fn();
    const { rerender } = render(<RenderedToolbar block={null} run={run} />);
    for (const name of ["Bold", "Italic", "Link"]) expect(button(name).disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toContain("Click any text");
    rerender(<RenderedToolbar block={null} refused run={run} />);
    expect(screen.getByRole("status").textContent).toContain("source only");
    rerender(<RenderedToolbar block={{ link: false }} run={run} />);
    expect(screen.getByRole("status").textContent).toContain("Esc");
    fireEvent.click(button("Bold"));
    fireEvent.click(button("Italic"));
    expect(run.mock.calls).toEqual([[{ name: "bold" }], [{ name: "italic" }]]);
  });

  it("link to an address, and say when it is none", () => {
    const run = vi.fn();
    render(<RenderedToolbar block={{ link: false }} run={run} />);
    fireEvent.click(button("Link"));
    const field = screen.getByLabelText("Link to") as HTMLInputElement;
    for (const typed of ["", "javascript:alert(1)"]) {
      fireEvent.change(field, { target: { value: typed } });
      fireEvent.click(button("Add link"));
      expect(field.getAttribute("aria-invalid")).toBe("true");
      const why = screen.getByRole("alert");
      expect(field.getAttribute("aria-describedby")).toBe(why.id);
    }
    expect(run).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "example.com" } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(button("Add link"));
    expect(run.mock.calls).toEqual([[{ name: "link", href: "https://example.com" }]]);
    expect(screen.queryByLabelText("Link to")).toBeNull();
  });

  it("Remove link only on a link; Escape closes the field alone and goes back to the text", () => {
    const run = vi.fn();
    const outside = vi.fn();
    document.addEventListener("keydown", outside);
    const { rerender } = render(<RenderedToolbar block={{ link: false }} run={run} />);
    fireEvent.click(button("Link"));
    expect(button("Remove link").disabled).toBe(true);
    fireEvent.keyDown(screen.getByLabelText("Link to"), { key: "Escape" });
    document.removeEventListener("keydown", outside);
    expect(outside).not.toHaveBeenCalled();
    expect(run.mock.calls).toEqual([[{ name: "focus" }]]);
    rerender(<RenderedToolbar block={{ link: true }} run={run} />);
    fireEvent.click(button("Link"));
    fireEvent.click(button("Remove link"));
    expect(run).toHaveBeenLastCalledWith({ name: "unlink" });
  });
});
