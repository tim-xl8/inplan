// The app's first-run layout is 1 pane (preview only; comments open as an overlay). Most component
// tests were written against the older two-pane layout (preview + Comments rail), so a test that has
// stored no layout gets that one here. Tests of the real first-run default set
// `globalThis.__realDefaultLayout = true` before rendering.
if (typeof Storage !== "undefined") {
  const real = Storage.prototype.getItem;
  Storage.prototype.getItem = function (this: Storage, key: string) {
    const v = real.call(this, key);
    if (v === null && key === "ap-layout" && !(globalThis as { __realDefaultLayout?: boolean }).__realDefaultLayout) {
      return JSON.stringify({ panes: 2 });
    }
    return v;
  };
}
