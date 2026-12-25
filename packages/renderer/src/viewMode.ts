// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect, useState } from "react";
import { hostApi, type ViewMode } from "./api";

/** The view the host's own control asks for (Api.viewMode); null: the host has none. */
export function useHostView(): ViewMode | null {
  const viewer = hostApi().viewMode ?? null;
  const [view, setView] = useState<ViewMode | null>(() => viewer?.get() ?? null);
  useEffect(() => {
    if (!viewer) return;
    setView(viewer.get());
    return viewer.subscribe(() => setView(viewer.get()));
  }, [viewer]);
  return view;
}
