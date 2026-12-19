// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect, useState, type JSX } from "react";
import { useT } from "./i18n";

/**
 * "Agent is thinking …" with fixed-width animated dots, and the "take back control" button (the
 * escape from a stuck lock) when `canTakeBack`. One indicator for every window that locks while the
 * agent holds the turn — the Markdown editor's status bar and the review window — so the wording
 * and the escape cannot drift apart.
 *
 * Only the words are a live region: the dots change twice a second and must not be announced.
 */
export function AgentThinking({ canTakeBack, onTakeBack, className }: { canTakeBack: boolean; onTakeBack: () => void; className?: string }): JSX.Element {
  const t = useT();
  const [dots, setDots] = useState(".");
  useEffect(() => {
    const id = setInterval(() => setDots((d) => (d.length >= 3 ? "." : d + " .")), 500);
    return () => clearInterval(id);
  }, []);
  return (
    <span className={`ap-thinking${className ? ` ${className}` : ""}`} title={t("status.thinkingTitle")}>
      <span role="status">{t("status.thinking")}</span> <span className="ap-dots" aria-hidden="true">{dots}</span>
      {canTakeBack && (
        <button type="button" className="ap-takeback" onClick={onTakeBack} title={t("status.takeBackTitle")}>
          {t("status.takeBack")}
        </button>
      )}
    </span>
  );
}
