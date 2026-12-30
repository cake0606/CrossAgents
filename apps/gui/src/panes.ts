// The layout around conversations, kept on this device in localStorage `crossagents.panes`:
//
// - Two conversations side by side: the routed session on the left, one more beside it.
//   Ctrl/⌘-click or middle-click an agent in the sidebar to open it beside.
// - Tabs in two docks (lib/docks.ts), one on the right and one under the conversations: 改动
//   (per-turn diffs), 文件 (browsing the workspace), 任务 (the task's details), 活动 (every agent's
//   replies, tools and messages on one timeline), 提交图 (the run's branches on a run page, else
//   the conversation's checkout) and 后台 (the agents' reminders, watches and the tasks being
//   verified). Which dock holds what is
//   the same everywhere; what a tab shows follows the focused conversation: the routed one, or
//   the one beside it once it was clicked last. Something opened on purpose (a turn's "查看变更",
//   a task card's turn) is `target` until the focus moves to another conversation. Terminals
//   (terminal.tsx) are tabs too, with their own project instead; so are the built-in browser's
//   pages (browser.tsx), each `web:<id>` remembering its url in this same saved layout.
//
// 事件流 (raw hub events) is for debugging, so only a development page or the mock preview offers
// it, and a saved layout that still names it loses just that tab.

import { useSyncExternalStore } from "react";
import { closeTab, dockOf, moveTab, restoreDocks, showTab, tabNamesFor, type DockId, type Docks } from "./lib/docks.ts";
import { extensionOfTab, filterDockTabs, isExtTab, type ExtTab } from "./extensions/tabs.ts";

export type PaneKind = "changes" | "files" | "preview" | "task" | "activity" | "events" | "graph" | "background";
/** A terminal's tab, by its id in the hub. */
export type TermTab = `term:${string}`;
/** A built-in browser tab (browser.tsx): its page is the `<id>`, the tab is `web:<id>`. */
export type WebTab = `web:${string}`;
/** A tab an extension registered (docs/EXTENSIONS.md §5): `ext:<name>/<id>`. */
export type { ExtTab };
export { isExtTab };
export type TabId = PaneKind | TermTab | WebTab | ExtTab;
export const isTermTab = (tab: TabId): tab is TermTab => tab.startsWith("term:");
export const termTab = (id: string): TermTab => `term:${id}`;
export const isWebTab = (tab: TabId): tab is WebTab => tab.startsWith("web:");
export const webTab = (id: string): WebTab => `web:${id}`;
export type DockTarget = DockId;
const LABELS: Record<PaneKind, string> = { changes: "改动", files: "文件", preview: "预览", task: "任务", activity: "活动", events: "事件流", graph: "提交图", background: "后台" };
/** Raw hub events: shown by the dev server and `preview:mock`, not by a packaged build. */
export const DEBUG_PANES = __BUILD__.dev || __MOCK__;
/** What the tool column's menu offers, in order. */
export const PANE_KINDS: { kind: PaneKind; label: string }[] = (Object.keys(LABELS) as PaneKind[])
  .filter((k) => k !== "events" || DEBUG_PANES)
  .map((kind) => ({ kind, label: LABELS[kind] }));

/** What a pane was opened for: an agent's turn (and file), or a task. */
export type Target = { agent?: string; turn?: string; file?: string; run?: string; task?: string };

type Panes = { beside: string | null; ratio: number; docks: Docks<TabId>; web: Record<string, string>; tabNames: Record<string, string> };

const KEY = "crossagents.panes";
const clamp = (r: number) => Math.min(0.75, Math.max(0.25, r));
/** Any kind a saved layout may name — including a pane the menu no longer offers, so `load` can recognise it. */
const isKind = (k: unknown): k is PaneKind => typeof k === "string" && k in LABELS;
/** Whether this build offers `kind` (事件流 only where debugging is on). */
export const offered = (k: PaneKind) => PANE_KINDS.some((p) => p.kind === k);
/** Whether a saved layout may name `k`: a built-in pane, a terminal, a browser page, or an extension tab. */
export const isTab = (k: unknown): k is TabId =>
  (typeof k === "string" && (k.startsWith("term:") || k.startsWith("web:"))) || isExtTab(k) || (isKind(k) && offered(k));
/** Whether this build offers `kind` in its menu. */
export const isPaneKind = isKind;
/** What an extension tab is called, until (or unless) its extension registers it again. */
const extLabels = new Map<ExtTab, string>();
/** What a tab is called. */
export const paneLabel = (k: PaneKind | ExtTab) => {
  if (isExtTab(k)) return extLabels.get(k) ?? k.slice(k.indexOf("/") + 1);
  return LABELS[k as PaneKind];
};
/** The tabs a first start has, all on the right. */
const FRESH: TabId[] = PANE_KINDS.map((p) => p.kind).filter((k) => k !== "events");
const listeners = new Set<() => void>();
let state: Panes = load();
/** The conversation clicked last, and what a tab was opened for: not kept across reloads. */
let focus: string | null = null;
let target: Target | null = null;
/**
 * In the floating drawer both docks are one row of tabs: the one showing, and whether something
 * opened on purpose asked for the drawer (its tab may be in the bottom dock, which floating hides).
 */
let floatTab: TabId | null = null;
let peek = false;
const sessionTargets = new Map<string, Target | null>();
let view: { state: Panes; focus: string | null; target: Target | null; floatTab: TabId | null; peek: boolean } = { state, focus, target, floatTab, peek };

/** The urls of the browser tabs a saved layout names, by tab; bad entries are dropped. */
function readWeb(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw && typeof raw === "object") {
    for (const [tab, url] of Object.entries(raw as Record<string, unknown>)) {
      if (tab.startsWith("web:") && typeof url === "string" && url) out[tab] = url;
    }
  }
  return out;
}

function load(): Panes {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (saved && typeof saved.ratio === "number") {
      const docks = restoreDocks(saved, isTab, FRESH);
      return { beside: saved.beside ?? null, ratio: clamp(saved.ratio), docks, web: readWeb(saved.web), tabNames: tabNamesFor(docks, saved.tabNames) };
    }
  } catch {
    // Fall through to the default.
  }
  return { beside: null, ratio: 0.5, docks: restoreDocks(null, isTab, FRESH), web: {}, tabNames: {} };
}

function changed() {
  view = { state, focus, target, floatTab, peek };
  listeners.forEach((l) => l());
}

function set(next: Panes) {
  state = next;
  try {
    const { docks, ...rest } = state;
    localStorage.setItem(KEY, JSON.stringify({ ...rest, ...docks }));
  } catch {
    // The layout then lasts for this page only.
  }
  changed();
}

const setDocks = (docks: Docks<TabId>) => set({ ...state, docks });

/** Names the tabs the extensions registered now; tabs they no longer register fall back to their id. */
export function setExtTabLabels(entries: readonly { tab: ExtTab; label: string }[]) {
  const current = new Set(entries.map((entry) => entry.tab));
  let dirty = false;
  for (const { tab, label } of entries) {
    if (extLabels.get(tab) === label) continue;
    extLabels.set(tab, label);
    dirty = true;
  }
  for (const tab of extLabels.keys()) {
    if (current.has(tab)) continue;
    extLabels.delete(tab);
    dirty = true;
  }
  if (dirty) changed();
}

/**
 * Drops extension tabs whose extension is not enabled now. Called only once the extension list
 * has arrived: before that, a saved `ext:` tab is kept rather than mistaken for a stale one.
 */
export function syncExtensionTabs(enabled: ReadonlySet<string>) {
  const keep = (tab: TabId) => !isExtTab(tab) || enabled.has(extensionOfTab(tab));
  const right = filterDockTabs(state.docks.right, keep);
  const bottom = filterDockTabs(state.docks.bottom, keep);
  if (right === state.docks.right && bottom === state.docks.bottom) return;
  const docks = { right, bottom };
  set({ ...state, docks, tabNames: tabNamesFor(docks, state.tabNames) });
}

/** Extension tabs the host already put in a dock; kept in localStorage so closing one sticks. */
const OFFERED_KEY = "crossagents.extTabs";
function readOffered(): Set<ExtTab> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(OFFERED_KEY) ?? "[]");
    return new Set(Array.isArray(saved) ? saved.filter(isExtTab) : []);
  } catch {
    return new Set();
  }
}
const offeredExtTabs = readOffered();
function saveOffered() {
  try {
    localStorage.setItem(OFFERED_KEY, JSON.stringify([...offeredExtTabs]));
  } catch {
    // This page still remembers them.
  }
}

/** Every registered extension tab with no dock now, for a dock's + menu (tabs.tsx `AddTab`). */
export const closedExtTabs = (): { tab: ExtTab; label: string }[] =>
  [...extLabels].filter(([tab]) => !dockOf(state.docks, tab)).map(([tab, label]) => ({ tab, label }));

/**
 * Puts a tab an extension just registered in the right dock without taking the front
 * (`placeTab(…, false)`): the dock's active tab stays. Only the first time: once offered, the
 * tab is remembered in localStorage, so one the person closed is not reopened by the host.
 */
export function offerExtTab(tab: ExtTab) {
  if (offeredExtTabs.has(tab)) return;
  offeredExtTabs.add(tab);
  saveOffered();
  if (dockOf(state.docks, tab)) return;
  placeTab(tab, "right", false);
}

/** Opens a tab picked from a dock's + menu; it comes to the front there. */
export function openExtTab(tab: ExtTab, dock: DockId) {
  offeredExtTabs.add(tab);
  saveOffered();
  setDocks(moveTab(state.docks, tab, dock));
}

/** Opens `name` beside the routed session; without one, just goes to it. */
export function openBeside(name: string) {
  if (!/^#\/s\//.test(window.location.hash)) {
    window.location.hash = `/s/${encodeURIComponent(name)}`;
    return;
  }
  set({ ...state, beside: name });
}

export const setBeside = (beside: string | null) => set({ ...state, beside });
export const closeBeside = () => set({ ...state, beside: null });
export const setRatio = (ratio: number) => set({ ...state, ratio: clamp(ratio) });

/** A conversation was clicked: the tabs follow it. */
export function focusSession(name: string) {
  if (focus === name) return;
  // The first click since the page loaded moves nothing: the tabs already show this one.
  if (!focus) {
    focus = name;
    changed();
    return;
  }
  sessionTargets.set(focus, target);
  focus = name;
  target = sessionTargets.get(name) ?? null;
  changed();
}

/** Shows `kind` wherever its tab is (on the right if it has none), for `what`. */
export function openTool(kind: PaneKind, what?: Target) {
  target = what ?? target;
  floatTab = kind;
  peek = true;
  setDocks(showTab(state.docks, kind));
}

/** Shows the tab the route opened, without unfolding the right dock for good. */
export function routeTool(kind: PaneKind) {
  floatTab = kind;
  setDocks(showTab(state.docks, kind, false));
}

/** The right dock's switch. Empty, it starts again with a closed tab, or the bottom dock's first. */
export function toggleTools() {
  const { right, bottom } = state.docks;
  if (right.open) return closeTools();
  if (right.tabs.length) return setDocks({ ...state.docks, right: { ...right, open: true } });
  const closed = PANE_KINDS.find((p) => !dockOf(state.docks, p.kind))?.kind ?? bottom.tabs[0];
  if (closed) setDocks(moveTab(state.docks, closed, "right"));
}

export function closeTools() {
  peek = false;
  setDocks({ ...state.docks, right: { ...state.docks.right, open: false } });
}

export const toggleBottom = () => setDocks({ ...state.docks, bottom: { ...state.docks.bottom, open: !state.docks.bottom.open } });
export const closeBottom = () => setDocks({ ...state.docks, bottom: { ...state.docks.bottom, open: false } });
export const clearTarget = () => {
  target = null;
  changed();
};

/** Shows `tab` where it is, and asks for the drawer when docking does not fit. */
export function peekTab(tab: TabId) {
  floatTab = tab;
  peek = true;
  setDocks(showTab(state.docks, tab));
}

/** Puts a new tab in `dock`. `show`: it comes to the front; else it just joins the row. */
export function placeTab(tab: TabId, dock: DockId, show = true) {
  if (show) {
    floatTab = tab;
    peek = true;
    return setDocks(moveTab(state.docks, tab, dock));
  }
  const { tabs, active, open } = state.docks[dock];
  setDocks({ ...state.docks, [dock]: { tabs: [...tabs, tab], active: active ?? tab, open: open || tabs.length === 0 } });
}

export function pickTab(dock: DockId, tab: TabId) {
  floatTab = tab;
  setDocks({ ...state.docks, [dock]: { ...state.docks[dock], active: tab } });
}

/**
 * Unfolds the dock `tab` is in and shows it there, so a tab opened from outside (an agent's
 * browser_open) is on screen rather than only built. A tab in no dock is left alone.
 */
export function showDockOf(tab: TabId) {
  const dock = dockOf(state.docks, tab);
  if (!dock) return;
  const current = state.docks[dock];
  if (!current.tabs.includes(tab) || (current.open && current.active === tab)) return;
  setDocks({ ...state.docks, [dock]: { ...current, active: tab, open: true } });
}

export const dropTab = (tab: TabId, dock: DockId, index?: number) => setDocks(moveTab(state.docks, tab, dock, index));

/**
 * Where a browser tab's page was, kept with the layout (crossagents.panes) so the tabs come
 * back at the same pages after a reload.
 */
export const webUrl = (tab: WebTab) => state.web[tab];

/** Remembers where `tab` went; the page calls this on every navigation. */
export function rememberWebUrl(tab: WebTab, url: string) {
  if (state.web[tab] === url) return;
  set({ ...state, web: { ...state.web, [tab]: url } });
}

/** A local display name only: page titles, terminal identities and extension labels stay live. */
export function renameTab(tab: TabId, name: string) {
  set({ ...state, tabNames: tabNamesFor(state.docks, { ...state.tabNames, [tab]: name }) });
}

export function shutTab(tab: TabId) {
  if (isExtTab(tab)) {
    offeredExtTabs.add(tab);
    saveOffered();
  }
  if (floatTab === tab) floatTab = null;
  const docks = closeTab(state.docks, tab);
  const web = { ...state.web };
  if (isWebTab(tab)) delete web[tab];
  set({ ...state, docks, web, tabNames: tabNamesFor(docks, state.tabNames) });
}

/** Kinds with no tab now, for a dock's + menu. */
export const closedKinds = (docks: Docks<TabId>) => PANE_KINDS.filter((p) => !dockOf(docks, p.kind));

/** The docks as they stand, for code outside React (a new browser tab's home dock). */
export const docksNow = (): Docks<TabId> => state.docks;

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const usePanes = () => useSyncExternalStore(subscribe, () => view.state);
export const useLayout = () => useSyncExternalStore(subscribe, () => view);
export const layoutNow = () => view;

/** Of the open conversations, the one the tool panes follow. */
export function focusedOf(primary: string, beside: string | null, focus: string | null): string {
  return focus && (focus === primary || focus === beside) ? focus : primary;
}
