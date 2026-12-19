/** The app's first-run layout is a single pane (preview only; comments open as an overlay). Tests
 *  that exercise the docked Comments rail or the Source tab store the two-pane layout explicitly
 *  with this, so the real first-run default stays untouched everywhere else. */
export function storeTwoPaneLayout(): void {
  localStorage.setItem("ap-layout", JSON.stringify({ panes: 2 }));
}
