// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The inplan workspace shell (contract.ts): everything below the embedding page's header. Chrome-style tabs, the
// new tab's address field, each tab's ⌄ menu (with Access), the optional toolbar, the viewer plugins that draw each
// tab, and the postMessage bridge to the host page.
//
//   <WorkspaceShell hostOrigin="https://agent-pool.com" hostWindow={window.parent} />
//
// The host opens tabs with `inplan:open`, registers its own plugins with `inplan:register-plugin`, and answers the
// shell's `inplan:request`s; the shell reports its tabs with `inplan:tabs` after every change.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  TAB_NARROW_WIDTH,
  accessModes,
  addressOf,
  canSetAccess,
  defaultAccess,
  initialTitle,
  parseAddress,
  pickPlugin,
  sameLocation,
  tabWidth,
  upsertPlugin,
  type Access,
  type Disposable,
  type HostMessage,
  type HostPluginDescriptor,
  type HostRequest,
  type MenuItem,
  type Opener,
  type ResourceLocation,
  type TabContext,
  type TabState,
  type ViewerPlugin,
} from "@inplan/core";
import { useT } from "../i18n";
import { IconClose, IconDown, IconFind, IconZoomIn, IconZoomOut } from "../Icons";
import { HostBridge } from "./bridge";
import { ICONS, defaultBuiltins, hostPlugin, iconSrc } from "./plugins";

export interface WorkspaceShellProps {
  /** The embedding page's origin; HostMessages from any other origin are ignored. */
  hostOrigin: string;
  /** The embedding page's window (usually `window.parent`); ShellMessages are posted to it. */
  hostWindow: Window;
  /** The built-in viewer plugins; defaults to `defaultBuiltins`. Add Office/Google plugins here. */
  builtins?: readonly ViewerPlugin[];
  /** How long a host request waits for its answer (ms). */
  requestTimeoutMs?: number;
}

/** Width the sticky + button takes at the end of the strip. */
const NEW_BUTTON_WIDTH = 32;
/** A key pressed in the shell this recently counts as "the member is typing" (an `auto` open stays in the background). */
const TYPING_MS = 2000;
export const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];

const ACCESS_KEYS: Record<Access, { label: string; hint: string; badge: string | null }> = {
  shared: { label: "ws.access.shared", hint: "ws.access.sharedHint", badge: null },
  agent: { label: "ws.access.agent", hint: "ws.access.agentHint", badge: "ws.badge.agent" },
  user: { label: "ws.access.user", hint: "ws.access.userHint", badge: "ws.badge.user" },
  review: { label: "ws.access.review", hint: "ws.access.reviewHint", badge: "ws.badge.review" },
};

let tabSeq = 0;
const newTabId = (): string => `tab-${Date.now().toString(36)}-${(++tabSeq).toString(36)}`;

/** The workspace path a tab's file lives at ("plan.md" for the plan), or null for web pages and new tabs. */
export function filePathOf(location: ResourceLocation): string | null {
  return location.kind === "plan" ? "plan.md" : location.kind === "file" ? location.path : null;
}

/** The sidecar (.inplan.md) a tab's comments live in; URL sidecars need a hash, so they're filled in async. */
function syncSidecar(location: ResourceLocation): string | null {
  if (location.kind !== "file") return null;
  return location.path.endsWith(".inplan.md") ? null : `${location.path}.inplan.md`;
}

async function urlSidecar(url: string): Promise<string | null> {
  try {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return null;
    const digest = await subtle.digest("SHA-256", new TextEncoder().encode(url));
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    const host = new URL(url).host.replace(/[^a-zA-Z0-9.-]/g, "_");
    return `.ap-plan/web/url_${host}_${hex.slice(0, 12)}.inplan.md`;
  } catch {
    return null;
  }
}

function isLocation(value: unknown): value is ResourceLocation {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (v.kind === "plan" || v.kind === "new") return true;
  if (v.kind === "file") return typeof v.path === "string" && v.path.length > 0;
  if (v.kind === "url") return typeof v.url === "string" && /^https?:\/\//i.test(v.url);
  return false;
}

function isDescriptor(value: unknown): value is HostPluginDescriptor {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    !!v.id &&
    Array.isArray(v.urls) &&
    v.urls.every((u) => typeof u === "string") &&
    typeof v.score === "number" &&
    typeof v.label === "string"
  );
}

const isEditable = (el: Element | null): boolean =>
  !!el && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || (el as HTMLElement).isContentEditable === true);

export function WorkspaceShell({ hostOrigin, hostWindow, builtins = defaultBuiltins, requestTimeoutMs }: WorkspaceShellProps): JSX.Element {
  const t = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const [tabs, setTabs] = useState<TabState[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [hostPlugins, setHostPlugins] = useState<ViewerPlugin[]>([]);
  const [showToolbar, setShowToolbar] = useState(false);
  const [zoom, setZoom] = useState<Record<string, number>>({});
  const [commentCounts, setCommentCounts] = useState<Record<string, number>>({});
  const [reloads, setReloads] = useState<Record<string, number>>({});
  const [menuFor, setMenuFor] = useState<{ tabId: string; anchor: DOMRect | null } | null>(null);

  const plugins = useMemo(() => [...builtins, ...hostPlugins], [builtins, hostPlugins]);
  const pluginById = useCallback((id: string | null) => (id ? (plugins.find((p) => p.id === id) ?? null) : null), [plugins]);

  // Latest values for callbacks that outlive a render (bridge handlers, plugin contexts).
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const pluginsRef = useRef(plugins);
  pluginsRef.current = plugins;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const lastKeyAt = useRef(0);

  // ---------- bridge ----------
  const bridgeRef = useRef<HostBridge | null>(null);
  const onHostMessageRef = useRef<(m: Exclude<HostMessage, { type: "inplan:answer" }>) => void>(() => {});
  const bridge = useCallback((): HostBridge => {
    if (!bridgeRef.current) {
      bridgeRef.current = new HostBridge(hostWindow, hostOrigin, (m) => onHostMessageRef.current(m), requestTimeoutMs);
    }
    return bridgeRef.current;
  }, [hostWindow, hostOrigin, requestTimeoutMs]);
  useEffect(() => {
    bridge().post({ type: "inplan:ready", version: 1 });
    return () => {
      bridgeRef.current?.dispose();
      bridgeRef.current = null;
    };
  }, [bridge]);
  const request = useCallback(<T,>(req: HostRequest): Promise<T> => bridge().request<T>(req), [bridge]);

  // ---------- tab operations ----------
  const makeTab = useCallback((location: ResourceLocation, opener: Opener, id = newTabId()): TabState => {
    const plugin = location.kind === "new" ? null : pickPlugin(location, pluginsRef.current);
    return {
      id,
      location,
      title: location.kind === "new" ? t("ws.newTab") : initialTitle(location),
      pluginId: plugin?.id ?? null,
      access: defaultAccess(opener),
      opener,
      sidecar: syncSidecar(location),
    };
  }, [t]);

  const fillUrlSidecar = useCallback((tab: TabState) => {
    if (tab.location.kind !== "url") return;
    const url = tab.location.url;
    void urlSidecar(url).then((sidecar) => {
      if (!sidecar) return;
      setTabs((list) => list.map((x) => (x.id === tab.id && x.location.kind === "url" && x.location.url === url ? { ...x, sidecar } : x)));
    });
  }, []);

  /** Open a location: select the tab that already shows it, or add one (selected unless `background`). */
  const openLocation = useCallback(
    (location: ResourceLocation, opener: Opener, background = false): string => {
      const existing = location.kind === "new" ? undefined : tabsRef.current.find((x) => sameLocation(x.location, location));
      if (existing) {
        if (!background) setSelected(existing.id);
        return existing.id;
      }
      const tab = makeTab(location, opener);
      tabsRef.current = [...tabsRef.current, tab];
      setTabs(tabsRef.current);
      if (!background || !selectedRef.current) setSelected(tab.id);
      fillUrlSidecar(tab);
      return tab.id;
    },
    [makeTab, fillUrlSidecar],
  );

  /** Navigate a (new) tab to a location in place. Returns false when nothing can show it. */
  const navigateTab = useCallback(
    (tabId: string, location: ResourceLocation): boolean => {
      const existing = tabsRef.current.find((x) => x.id !== tabId && sameLocation(x.location, location));
      if (existing) {
        // Already open elsewhere: go there and drop this new tab, like a browser switching to an open tab.
        tabsRef.current = tabsRef.current.filter((x) => x.id !== tabId);
        setTabs(tabsRef.current);
        setSelected(existing.id);
        return true;
      }
      const old = tabsRef.current.find((x) => x.id === tabId);
      if (!old) return false;
      const tab = makeTab(location, old.opener, tabId);
      if (!tab.pluginId) return false;
      tabsRef.current = tabsRef.current.map((x) => (x.id === tabId ? tab : x));
      setTabs(tabsRef.current);
      fillUrlSidecar(tab);
      return true;
    },
    [makeTab, fillUrlSidecar],
  );

  const closeTab = useCallback((tabId: string) => {
    const list = tabsRef.current;
    const i = list.findIndex((x) => x.id === tabId);
    if (i < 0) return;
    const next = list.filter((x) => x.id !== tabId);
    tabsRef.current = next;
    setTabs(next);
    setMenuFor((m) => (m?.tabId === tabId ? null : m));
    if (selectedRef.current === tabId) setSelected(next[Math.min(i, next.length - 1)]?.id ?? null);
  }, []);

  const newTab = useCallback(() => openLocation({ kind: "new" }, "member"), [openLocation]);

  const setAccess = useCallback(
    (tabId: string, access: Access, by: Opener): boolean => {
      const tab = tabsRef.current.find((x) => x.id === tabId);
      if (!tab) return false;
      const offered = accessModes(pluginById(tab.pluginId));
      if (tab.access === access || !canSetAccess(tab, access, by, offered)) return false;
      tabsRef.current = tabsRef.current.map((x) => (x.id === tabId ? { ...x, access } : x));
      setTabs(tabsRef.current);
      return true;
    },
    [pluginById],
  );

  // ---------- host messages ----------
  onHostMessageRef.current = (m) => {
    switch (m.type) {
      case "inplan:open": {
        if (!isLocation(m.location)) return;
        const opener: Opener = m.opener === "agent" ? "agent" : "member";
        const root = rootRef.current;
        const busy =
          !!root &&
          ((isEditable(document.activeElement) && root.contains(document.activeElement)) || Date.now() - lastKeyAt.current < TYPING_MS);
        openLocation(m.location, opener, !!m.auto && busy);
        return;
      }
      case "inplan:register-plugin": {
        if (!isDescriptor(m.plugin)) return;
        const plugin = hostPlugin(m.plugin);
        setHostPlugins((list) => upsertPlugin(list, plugin));
        return;
      }
      case "inplan:set-access":
        if (m.by === "agent" || m.by === "member") setAccess(m.tabId, m.access, m.by);
        return;
    }
  };

  // A newly registered plugin may take tabs nothing could show before.
  useEffect(() => {
    const list = tabsRef.current;
    let changed = false;
    const next = list.map((x) => {
      if (x.location.kind === "new" || (x.pluginId && plugins.some((p) => p.id === x.pluginId))) return x;
      const plugin = pickPlugin(x.location, plugins);
      if ((plugin?.id ?? null) === x.pluginId) return x;
      changed = true;
      return { ...x, pluginId: plugin?.id ?? null };
    });
    if (changed) {
      tabsRef.current = next;
      setTabs(next);
    }
  }, [plugins]);

  // Tell the host after every change.
  useEffect(() => {
    bridge().post({ type: "inplan:tabs", tabs, selected });
  }, [bridge, tabs, selected]);

  // ---------- plugin contexts (one per tab, live getters) ----------
  const listeners = useRef(new Map<string, Set<() => void>>());
  const contexts = useRef(new Map<string, TabContext>());
  const contextFor = useCallback(
    (tabId: string): TabContext => {
      let ctx = contexts.current.get(tabId);
      if (ctx) return ctx;
      let lastTab = tabsRef.current.find((x) => x.id === tabId)!;
      ctx = {
        get tab() {
          lastTab = tabsRef.current.find((x) => x.id === tabId) ?? lastTab;
          return lastTab;
        },
        get zoom() {
          return zoomRef.current[tabId] ?? 1;
        },
        host: (req) => request(req),
        setTitle: (title) => {
          if (typeof title !== "string" || !title.trim()) return;
          tabsRef.current = tabsRef.current.map((x) => (x.id === tabId && x.title !== title ? { ...x, title } : x));
          setTabs(tabsRef.current);
        },
        startedCommenting: () => setShowToolbar(true),
        setCommentCount: (count) => setCommentCounts((c) => (c[tabId] === count ? c : { ...c, [tabId]: Math.max(0, Math.floor(count) || 0) })),
        onChange: (listener) => {
          let set = listeners.current.get(tabId);
          if (!set) listeners.current.set(tabId, (set = new Set()));
          set.add(listener);
          return { dispose: () => set!.delete(listener) };
        },
      };
      contexts.current.set(tabId, ctx);
      return ctx;
    },
    [request],
  );

  // Notify a tab's plugin when its tab or zoom changed; forget closed tabs.
  const prevSeen = useRef(new Map<string, { tab: TabState; zoom: number }>());
  useEffect(() => {
    const seen = new Map<string, { tab: TabState; zoom: number }>();
    for (const tab of tabs) {
      const z = zoom[tab.id] ?? 1;
      seen.set(tab.id, { tab, zoom: z });
      const prev = prevSeen.current.get(tab.id);
      if (prev && (prev.tab !== tab || prev.zoom !== z)) for (const l of listeners.current.get(tab.id) ?? []) l();
    }
    for (const id of prevSeen.current.keys()) {
      if (!seen.has(id)) {
        contexts.current.delete(id);
        listeners.current.delete(id);
      }
    }
    prevSeen.current = seen;
  }, [tabs, zoom]);

  // ---------- keyboard ----------
  const tabRefs = useRef(new Map<string, HTMLDivElement>());
  const focusTab = (id: string) => requestAnimationFrame(() => tabRefs.current.get(id)?.focus());

  const onRootKeyDown = (e: ReactKeyboardEvent) => {
    lastKeyAt.current = Date.now();
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "t") {
      e.preventDefault();
      newTab();
    } else if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "w") {
      e.preventDefault();
      if (selectedRef.current) closeTab(selectedRef.current);
    }
  };

  const onTabKeyDown = (e: ReactKeyboardEvent, tabId: string) => {
    if (e.target !== e.currentTarget) return; // keys inside the tab's own buttons act on those buttons
    const list = tabsRef.current;
    const i = list.findIndex((x) => x.id === tabId);
    let target: TabState | undefined;
    if (e.key === "ArrowRight") target = list[(i + 1) % list.length];
    else if (e.key === "ArrowLeft") target = list[(i - 1 + list.length) % list.length];
    else if (e.key === "Home") target = list[0];
    else if (e.key === "End") target = list[list.length - 1];
    else if (e.key === "Delete") {
      e.preventDefault();
      const after = list[i + 1] ?? list[i - 1];
      closeTab(tabId);
      if (after) focusTab(after.id);
      return;
    } else if (e.key === "ArrowDown" && (e.altKey || e.shiftKey)) {
      e.preventDefault();
      const anchor = e.currentTarget.getBoundingClientRect();
      setMenuFor({ tabId, anchor });
      return;
    }
    if (!target) return;
    e.preventDefault();
    setSelected(target.id);
    focusTab(target.id);
  };

  // ---------- strip width ----------
  const stripRef = useRef<HTMLDivElement>(null);
  const [stripWidth, setStripWidth] = useState(0);
  useLayoutEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const measure = () => {
      // clientWidth includes the strip's padding; tabs only get the content box.
      const cs = getComputedStyle(el);
      const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      setStripWidth(Math.max(0, el.clientWidth - pad));
    };
    measure();
    const RO = (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
    const ro = RO ? new RO(measure) : null;
    ro?.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  const width = tabWidth(Math.max(0, stripWidth - NEW_BUTTON_WIDTH), tabs.length);
  const narrow = width < TAB_NARROW_WIDTH;

  // Keep the selected tab in view when the strip scrolls sideways.
  useEffect(() => {
    if (!selected) return;
    tabRefs.current.get(selected)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selected, width, tabs.length]);

  // ---------- render ----------
  const selectedTab = tabs.find((x) => x.id === selected) ?? null;
  const selectedPlugin = selectedTab ? pluginById(selectedTab.pluginId) : null;
  const menuTab = menuFor ? (tabs.find((x) => x.id === menuFor.tabId) ?? null) : null;

  return (
    <div className="ap-ws" ref={rootRef} onKeyDown={onRootKeyDown}>
      <div className="ap-ws-strip" ref={stripRef}>
        <div className="ap-ws-tablist" role="tablist" aria-label={t("ws.tabs")}>
          {tabs.map((tab) => {
            const plugin = pluginById(tab.pluginId);
            const isSel = tab.id === selected;
            const icon = tab.location.kind === "new" ? null : iconSrc(plugin?.icon?.(tab.location) ?? ICONS.doc);
            const badgeKey = accessModes(plugin).length > 0 ? ACCESS_KEYS[tab.access].badge : null;
            return (
              <div
                key={tab.id}
                ref={(el) => {
                  if (el) tabRefs.current.set(tab.id, el);
                  else tabRefs.current.delete(tab.id);
                }}
                id={`ap-ws-tab-${tab.id}`}
                role="tab"
                aria-selected={isSel}
                aria-controls={`ap-ws-panel-${tab.id}`}
                tabIndex={isSel ? 0 : -1}
                title={tab.location.kind === "new" ? tab.title : addressOf(tab.location)}
                className={`ap-ws-tab${isSel ? " ap-ws-tab--selected" : ""}${narrow ? " ap-ws-tab--narrow" : ""}`}
                style={{ width, flex: "0 0 auto" }}
                data-access={tab.access}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault(); // middle-click closes, as in a browser
                    closeTab(tab.id);
                  }
                }}
                onClick={() => setSelected(tab.id)}
                onKeyDown={(e) => onTabKeyDown(e, tab.id)}
              >
                {icon ? <img className="ap-ws-tab-icon" src={icon} alt="" aria-hidden="true" /> : <span className="ap-ws-tab-icon" aria-hidden="true" />}
                <span className="ap-ws-tab-title">{tab.title}</span>
                {badgeKey && (
                  <span className="ap-ws-badge" title={t(ACCESS_KEYS[tab.access].hint)}>
                    {t(badgeKey)}
                  </span>
                )}
                <button
                  type="button"
                  className="ap-ws-tab-btn ap-ws-tab-menu"
                  tabIndex={-1}
                  aria-label={t("ws.tabMenu", { title: tab.title })}
                  aria-haspopup="menu"
                  aria-expanded={menuFor?.tabId === tab.id}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelected(tab.id);
                    const anchor = e.currentTarget.getBoundingClientRect(); // read now: React clears currentTarget after the handler
                    setMenuFor((m) => (m?.tabId === tab.id ? null : { tabId: tab.id, anchor }));
                  }}
                >
                  <IconDown />
                </button>
                <button
                  type="button"
                  className="ap-ws-tab-btn ap-ws-tab-close"
                  tabIndex={-1}
                  aria-label={t("ws.closeTab", { title: tab.title })}
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(tab.id);
                  }}
                >
                  <IconClose />
                </button>
              </div>
            );
          })}
        </div>
        {/* Right after the last tab; sticky so it stays visible when the strip scrolls sideways. */}
        <button
          type="button"
          className="ap-ws-newtab"
          style={{ position: "sticky", right: 0, flex: `0 0 ${NEW_BUTTON_WIDTH}px` }}
          aria-label={t("ws.newTab")}
          title={t("ws.newTabTitle")}
          onClick={newTab}
        >
          +
        </button>
      </div>

      {showToolbar && selectedTab && selectedTab.location.kind !== "new" && (
        <Toolbar
          tab={selectedTab}
          plugin={selectedPlugin}
          zoom={zoom[selectedTab.id] ?? 1}
          setZoom={(z) => setZoom((all) => ({ ...all, [selectedTab.id]: z }))}
          commentCount={commentCounts[selectedTab.id] ?? 0}
          ctx={() => contextFor(selectedTab.id)}
          onSend={() => bridge().post({ type: "inplan:send-to-agent", tabId: selectedTab.id })}
        />
      )}

      <div className="ap-ws-body">
        {tabs.length === 0 && <div className="ap-ws-empty">{t("ws.empty")}</div>}
        {tabs.map((tab) => {
          const plugin = pluginById(tab.pluginId);
          return (
            <div
              key={tab.id}
              id={`ap-ws-panel-${tab.id}`}
              role="tabpanel"
              aria-labelledby={`ap-ws-tab-${tab.id}`}
              className="ap-ws-panel"
              hidden={tab.id !== selected}
            >
              {tab.location.kind === "new" ? (
                <NewTabPage
                  active={tab.id === selected}
                  request={request}
                  onOpen={(loc) => navigateTab(tab.id, loc)}
                  onCancel={() => closeTab(tab.id)}
                />
              ) : plugin ? (
                <PluginView key={`${plugin.id}:${reloads[tab.id] ?? 0}:${addressOf(tab.location)}`} plugin={plugin} ctx={contextFor(tab.id)} />
              ) : (
                <div className="ap-ws-notice">{t("ws.noViewer")}</div>
              )}
            </div>
          );
        })}
      </div>

      {menuTab && (
        <TabMenu
          tab={menuTab}
          plugin={pluginById(menuTab.pluginId)}
          anchor={menuFor?.anchor ?? null}
          ctx={menuTab.location.kind === "new" ? null : contextFor(menuTab.id)}
          showToolbar={showToolbar}
          onToggleToolbar={() => setShowToolbar((v) => !v)}
          onReload={() => setReloads((r) => ({ ...r, [menuTab.id]: (r[menuTab.id] ?? 0) + 1 }))}
          onClose={() => closeTab(menuTab.id)}
          onSetAccess={(a) => setAccess(menuTab.id, a, "member")}
          request={request}
          onDismiss={() => setMenuFor(null)}
        />
      )}
    </div>
  );
}

// ---------- a plugin's view ----------

function PluginView({ plugin, ctx }: { plugin: ViewerPlugin; ctx: TabContext }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let d: Disposable | null = null;
    try {
      d = plugin.render(el, ctx);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    return () => {
      try {
        d?.dispose();
      } catch {
        /* a plugin's cleanup failing must not take the shell down */
      }
    };
  }, [plugin, ctx]);
  return (
    <>
      {error && (
        <div className="ap-ws-notice ap-ws-notice--error" role="alert">
          {ctx.tab.title}: {error}
        </div>
      )}
      <div ref={ref} className="ap-ws-view" data-plugin={plugin.id} />
    </>
  );
}

// ---------- new tab ----------

function NewTabPage({
  active,
  request,
  onOpen,
  onCancel,
}: {
  active: boolean;
  request: <T>(req: HostRequest) => Promise<T>;
  onOpen: (location: ResourceLocation) => boolean;
  onCancel: () => void;
}): JSX.Element {
  const t = useT();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [recent, setRecent] = useState<string[]>([]);
  const [highlight, setHighlight] = useState(-1);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let alive = true;
    request<{ paths?: unknown }>({ op: "files.recent" })
      .then((answer) => {
        const paths = Array.isArray(answer?.paths) ? answer.paths.filter((p): p is string => typeof p === "string" && !!p) : [];
        if (alive) setRecent(paths);
      })
      .catch(() => {
        /* no recent files: plan.md is still suggested */
      });
    return () => {
      alive = false;
    };
  }, [request]);

  useEffect(() => {
    if (active) inputRef.current?.focus();
  }, [active]);

  const suggestions = useMemo(() => {
    const all = ["plan.md", ...recent.filter((p) => p !== "plan.md")];
    const q = value.trim().toLowerCase();
    return q ? all.filter((p) => p.toLowerCase().includes(q)) : all;
  }, [recent, value]);

  const go = (text: string) => {
    const parsed = parseAddress(text);
    if (!parsed.ok) {
      if (parsed.error !== "empty") setError(t(parsed.error === "outside" ? "ws.err.outside" : "ws.err.invalidUrl"));
      return;
    }
    if (!onOpen(parsed.location)) setError(t("ws.err.noViewer", { address: addressOf(parsed.location) }));
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      go(highlight >= 0 && suggestions[highlight] ? suggestions[highlight] : value);
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (value) {
        setValue("");
        setError(null);
        setHighlight(-1);
      } else onCancel();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setHighlight((h) => Math.min(suggestions.length - 1, h + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlight((h) => Math.max(-1, h - 1));
    }
  };

  const listId = useMemo(() => `ap-ws-sugg-${Math.random().toString(36).slice(2, 8)}`, []);
  return (
    <div className="ap-ws-newpage">
      <input
        ref={inputRef}
        className="ap-ws-address"
        type="text"
        role="combobox"
        aria-label={t("ws.address")}
        aria-expanded={suggestions.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={highlight >= 0 ? `${listId}-${highlight}` : undefined}
        aria-invalid={!!error}
        placeholder={t("ws.addressPlaceholder")}
        spellCheck={false}
        autoComplete="off"
        value={value}
        onChange={(e) => {
          setValue(e.target.value);
          setError(null);
          setHighlight(-1);
        }}
        onKeyDown={onKeyDown}
      />
      {error && (
        <div className="ap-ws-error" role="alert">
          {error}
        </div>
      )}
      {suggestions.length > 0 && (
        <ul className="ap-ws-suggestions" id={listId} role="listbox" aria-label={t("ws.suggestions")}>
          {suggestions.map((p, i) => (
            <li
              key={p}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === highlight}
              className={i === highlight ? "ap-ws-suggestion ap-ws-suggestion--active" : "ap-ws-suggestion"}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setHighlight(i)}
              onClick={() => go(p)}
            >
              {p}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ---------- tab menu ----------

interface TabMenuProps {
  tab: TabState;
  plugin: ViewerPlugin | null;
  anchor: DOMRect | null;
  ctx: TabContext | null;
  showToolbar: boolean;
  onToggleToolbar(): void;
  onReload(): void;
  onClose(): void;
  onSetAccess(access: Access): void;
  request: <T>(req: HostRequest) => Promise<T>;
  onDismiss(): void;
}

function TabMenu({ tab, plugin, anchor, ctx, showToolbar, onToggleToolbar, onReload, onClose, onSetAccess, request, onDismiss }: TabMenuProps): JSX.Element {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node) && !(e.target as Element | null)?.closest?.(".ap-ws-tab-menu")) onDismiss();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onDismiss();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [onDismiss]);

  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("[role^=menuitem]")?.focus();
  }, [confirmDelete]);

  const pluginItems: MenuItem[] = useMemo(() => {
    if (!plugin?.menu || !ctx) return [];
    try {
      return plugin.menu(ctx) ?? [];
    } catch {
      return [];
    }
  }, [plugin, ctx]);
  const modes = accessModes(plugin);
  const path = filePathOf(tab.location);
  const name = tab.location.kind === "file" ? tab.title : (path ?? tab.title);

  const run = (fn: () => void | Promise<unknown>, keepOpen = false) => {
    if (!keepOpen) onDismiss();
    try {
      const r = fn();
      if (r && typeof (r as Promise<unknown>).catch === "function") {
        (r as Promise<unknown>).catch((err: unknown) => console.warn("[inplan] tab menu action failed", err));
      }
    } catch (err) {
      console.warn("[inplan] tab menu action failed", err);
    }
  };

  const copy = (text: string) => navigator.clipboard?.writeText(text);

  const onMenuKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = Array.from(ref.current?.querySelectorAll<HTMLElement>("[role^=menuitem]") ?? []);
    const i = items.indexOf(document.activeElement as HTMLElement);
    const next = items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length];
    next?.focus();
  };

  const style: CSSProperties = anchor ? { position: "fixed", top: anchor.bottom + 4, left: Math.max(4, anchor.right - 260) } : {};

  if (confirmDelete && path) {
    return (
      <div ref={ref} className="ap-ws-menu" role="menu" aria-label={t("ws.menu.delete")} style={style} onKeyDown={onMenuKeyDown}>
        <div className="ap-ws-menu-text">{t("ws.menu.deleteConfirm", { name })}</div>
        {error && (
          <div className="ap-ws-error" role="alert">
            {error}
          </div>
        )}
        <button
          type="button"
          role="menuitem"
          className="ap-ws-menu-item ap-ws-menu-item--danger"
          onClick={() =>
            run(async () => {
              try {
                await request({ op: "file.delete", path });
                onDismiss();
                onClose();
              } catch (err) {
                setError(t("ws.menu.deleteFailed", { name, error: err instanceof Error ? err.message : String(err) }));
              }
            }, true)
          }
        >
          {t("ws.menu.deleteYes")}
        </button>
        <button type="button" role="menuitem" className="ap-ws-menu-item" onClick={() => setConfirmDelete(false)}>
          {t("ws.menu.deleteNo")}
        </button>
      </div>
    );
  }

  return (
    <div ref={ref} className="ap-ws-menu" role="menu" aria-label={t("ws.tabMenu", { title: tab.title })} style={style} onKeyDown={onMenuKeyDown}>
      {pluginItems.map((item) =>
        item.checked !== undefined ? (
          <button
            key={`p-${item.id}`}
            type="button"
            role="menuitemcheckbox"
            aria-checked={item.checked}
            className={item.tone === "danger" ? "ap-ws-menu-item ap-ws-menu-item--danger" : "ap-ws-menu-item"}
            onClick={() => run(() => plugin?.onMenu?.(item.id, ctx!))}
          >
            <span className="ap-ws-check" aria-hidden="true">{item.checked ? "✓" : ""}</span>
            {item.label}
          </button>
        ) : (
          <button
            key={`p-${item.id}`}
            type="button"
            role="menuitem"
            className={item.tone === "danger" ? "ap-ws-menu-item ap-ws-menu-item--danger" : "ap-ws-menu-item"}
            onClick={() => run(() => plugin?.onMenu?.(item.id, ctx!))}
          >
            {item.label}
          </button>
        ),
      )}
      {pluginItems.length > 0 && <div className="ap-ws-menu-sep" role="separator" />}
      {path && (
        <button type="button" role="menuitem" className="ap-ws-menu-item" onClick={() => run(() => request({ op: "file.download", path }))}>
          {t("ws.menu.download")}
        </button>
      )}
      {path && (
        <button type="button" role="menuitem" className="ap-ws-menu-item" onClick={() => run(() => copy(path))}>
          {t("ws.menu.copyPath")}
        </button>
      )}
      {tab.location.kind === "url" && (
        <button type="button" role="menuitem" className="ap-ws-menu-item" onClick={() => run(() => copy(addressOf(tab.location)))}>
          {t("ws.menu.copyLink")}
        </button>
      )}
      {tab.location.kind !== "new" && (
        <button type="button" role="menuitem" className="ap-ws-menu-item" onClick={() => run(onReload)}>
          {t("ws.menu.reload")}
        </button>
      )}
      <button type="button" role="menuitem" className="ap-ws-menu-item" onClick={() => run(onClose)}>
        {t("ws.menu.close")}
      </button>
      <div className="ap-ws-menu-sep" role="separator" />
      <button type="button" role="menuitemcheckbox" aria-checked={showToolbar} className="ap-ws-menu-item" onClick={() => run(onToggleToolbar)}>
        <span className="ap-ws-check" aria-hidden="true">{showToolbar ? "✓" : ""}</span>
        {t("ws.menu.showToolbar")}
      </button>
      {modes.length > 0 && (
        <>
          <div className="ap-ws-menu-sep" role="separator" />
          <div role="group" aria-label={t("ws.access")} className="ap-ws-menu-group">
            <div className="ap-ws-menu-heading" aria-hidden="true">
              {t("ws.access")}
            </div>
            {modes.map((mode) => (
              <button
                key={mode}
                type="button"
                role="menuitemradio"
                aria-checked={tab.access === mode}
                className="ap-ws-menu-item ap-ws-menu-radio"
                onClick={() => run(() => onSetAccess(mode))}
              >
                <span className="ap-ws-check" aria-hidden="true">{tab.access === mode ? "●" : ""}</span>
                <span className="ap-ws-menu-label">
                  {t(ACCESS_KEYS[mode].label)}
                  <span className="ap-ws-menu-hint">{t(ACCESS_KEYS[mode].hint)}</span>
                </span>
              </button>
            ))}
          </div>
        </>
      )}
      {tab.location.kind === "file" && (
        <>
          <div className="ap-ws-menu-sep" role="separator" />
          <button type="button" role="menuitem" className="ap-ws-menu-item ap-ws-menu-item--danger" onClick={() => setConfirmDelete(true)}>
            {t("ws.menu.delete")}
          </button>
        </>
      )}
    </div>
  );
}

// ---------- toolbar ----------

function Toolbar({
  tab,
  plugin,
  zoom,
  setZoom,
  commentCount,
  ctx,
  onSend,
}: {
  tab: TabState;
  plugin: ViewerPlugin | null;
  zoom: number;
  setZoom(z: number): void;
  commentCount: number;
  ctx(): TabContext;
  onSend(): void;
}): JSX.Element {
  const t = useT();
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState("");
  const [sent, setSent] = useState(false);
  useEffect(() => setSent(false), [tab.id]);

  const step = (dir: 1 | -1) => {
    const next = dir > 0 ? ZOOM_STEPS.find((z) => z > zoom + 1e-6) : [...ZOOM_STEPS].reverse().find((z) => z < zoom - 1e-6);
    if (next !== undefined) setZoom(next);
  };
  const find = (q: string) => {
    if (!q) return;
    if (plugin?.find) plugin.find(q, ctx());
    else (window as unknown as { find?: (s: string) => boolean }).find?.(q);
  };
  const countLabel = commentCount === 1 ? t("ws.comment") : t("ws.comments", { n: commentCount });

  return (
    <div className="ap-ws-toolbar" role="toolbar" aria-label={t("ws.toolbar")}>
      <button type="button" className="ap-ws-tool" aria-label={t("ws.zoomOut")} title={t("ws.zoomOut")} onClick={() => step(-1)} disabled={zoom <= ZOOM_STEPS[0]!}>
        <IconZoomOut />
      </button>
      <button type="button" className="ap-ws-tool ap-ws-zoom" title={t("ws.zoomReset")} onClick={() => setZoom(1)}>
        {Math.round(zoom * 100)}%
      </button>
      <button
        type="button"
        className="ap-ws-tool"
        aria-label={t("ws.zoomIn")}
        title={t("ws.zoomIn")}
        onClick={() => step(1)}
        disabled={zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]!}
      >
        <IconZoomIn />
      </button>
      <button type="button" className="ap-ws-tool" title={t("ws.fitTitle")} onClick={() => setZoom(1)}>
        {t("ws.fit")}
      </button>
      <span className="ap-ws-toolsep" aria-hidden="true" />
      <button type="button" className="ap-ws-tool" aria-label={t("ws.find")} title={t("ws.find")} aria-pressed={finding} onClick={() => setFinding((f) => !f)}>
        <IconFind />
      </button>
      {finding && (
        <input
          className="ap-ws-find"
          type="search"
          aria-label={t("ws.findPlaceholder")}
          placeholder={t("ws.findPlaceholder")}
          value={query}
          autoFocus
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              find(query);
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setFinding(false);
            }
          }}
        />
      )}
      {plugin?.openComments ? (
        <button type="button" className="ap-ws-tool ap-ws-count" onClick={() => plugin.openComments!(ctx())}>
          {countLabel}
        </button>
      ) : (
        <span className="ap-ws-count">{countLabel}</span>
      )}
      <span className="ap-ws-toolspacer" />
      {sent && (
        <span className="ap-ws-sent" role="status">
          {t("ws.sent")}
        </span>
      )}
      <button
        type="button"
        className="ap-ws-send"
        onClick={() => {
          onSend();
          setSent(true);
        }}
      >
        {t("ws.sendToAgent")}
      </button>
    </div>
  );
}
