// A dock's row of tabs, and dragging them: to reorder, or to the other dock. Pointer events rather
// than HTML5 drag and drop, which would hide the drop zones behind a system cursor and stop at a
// terminal's canvas. Where a tab lands is lib/docks.ts `dropTarget`. In the floating drawer tabs
// do not drag: there is nowhere else to put them.

import { useEffect, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from "react";
import { Icon } from "./components";
import { browserAvailable, closeBrowserTab, newBrowserTab, useBrowserLabel } from "./browser";
import { dropTarget, type DockId, type Drop, type Rect, type Strip } from "./lib/docks";
import { isImeEvent } from "./lib/ime";
import { closedExtTabs, closedKinds, dropTab, isTermTab, isWebTab, openExtTab, openTool, paneLabel, pickTab, renameTab, shutTab, useLayout, type TabId } from "./panes";
import { ScrollThumb } from "./scrollthumb";
import { closeTerminal, newTerminal, terminalsAvailable, useTabLabel, useTerminalScope } from "./terminal";

/** Pixels a pointer moves before a press on a tab becomes a drag. */
const DRAG_FROM = 5;

type Drag = { tab: TabId; x: number; y: number; drop: Drop | null };
let drag: Drag | null = null;
const listeners = new Set<() => void>();
const setDrag = (next: Drag | null) => {
  drag = next;
  listeners.forEach((l) => l());
};
const useDrag = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => drag,
  );

const rectOf = (el: Element | null): Rect | null => {
  if (!el) return null;
  const { left, top, right, bottom } = el.getBoundingClientRect();
  return { left, top, right, bottom };
};

/** What is on screen now, for `dropTarget`. */
function measure(x: number, y: number, tab: TabId): Drop | null {
  const center = rectOf(document.querySelector(".center-col > .main"));
  if (!center) return null;
  const strips: Strip[] = [...document.querySelectorAll<HTMLElement>("[data-tabstrip]")].map((el) => ({
    dock: el.dataset.tabstrip as DockId,
    rect: rectOf(el)!,
    tabs: [...el.querySelectorAll<HTMLElement>("[data-tab]")].map((t) => {
      const r = t.getBoundingClientRect();
      return { id: t.dataset.tab!, left: r.left, right: r.right };
    }),
  }));
  return dropTarget(x, y, tab, { strips, center, right: rectOf(document.querySelector("[data-tabdock=right]")), bottom: rectOf(document.querySelector("[data-tabdock=bottom]")) });
}

/** Press on a tab: past DRAG_FROM it is a drag, and letting go drops it; Escape calls it off. */
function startDrag(e: ReactPointerEvent, tab: TabId, onDragged: () => void) {
  if (e.button !== 0) return;
  const x0 = e.clientX;
  const y0 = e.clientY;
  let moving = false;
  const move = (ev: PointerEvent) => {
    if (!moving && Math.hypot(ev.clientX - x0, ev.clientY - y0) < DRAG_FROM) return;
    if (!moving) {
      moving = true;
      onDragged();
      document.body.classList.add("tab-dragging");
    }
    setDrag({ tab, x: ev.clientX, y: ev.clientY, drop: measure(ev.clientX, ev.clientY, tab) });
  };
  const finish = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", finish);
    window.removeEventListener("keydown", key, true);
    document.body.classList.remove("tab-dragging");
    setDrag(null);
  };
  const up = () => {
    const drop = drag?.drop;
    finish();
    if (drop) dropTab(tab, drop.dock, drop.index);
  };
  const key = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape") return;
    ev.stopPropagation();
    finish();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", finish);
  window.addEventListener("keydown", key, true);
}

/** What a tab is called. */
function useLabels() {
  const termLabel = useTabLabel();
  const webLabel = useBrowserLabel();
  const { state } = useLayout();
  return (tab: TabId) => {
    const original = isTermTab(tab) ? termLabel(tab) : isWebTab(tab) ? webLabel(tab) : paneLabel(tab);
    return { original, name: state.tabNames[tab] ?? original };
  };
}

function TabLabel({ tab, name, original, active, onPick }: { tab: TabId; name: string; original: string; active: boolean; onPick: () => void }) {
  // Freeze the initial text while editing, even if the website updates its title.
  const [initial, setInitial] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  if (initial !== null) return (
    <input
      className="dock-tab-name"
      aria-label="重命名标签页"
      placeholder="留空恢复原标题"
      title="回车保存，Esc 取消，留空恢复原标题"
      autoFocus
      defaultValue={initial}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={(e) => {
        if (e.currentTarget.value !== initial) renameTab(tab, e.currentTarget.value);
        setInitial(null);
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (isImeEvent(e) || (e.key !== "Enter" && e.key !== "Escape")) return;
        e.preventDefault();
        if (e.key === "Escape") e.currentTarget.value = initial;
        e.currentTarget.blur();
        requestAnimationFrame(() => button.current?.focus());
      }}
    />
  );
  return (
    <button
      ref={button}
      type="button"
      role="tab"
      className="dock-tab-pick"
      aria-selected={active}
      aria-keyshortcuts="F2"
      title={`${name}${name === original ? "" : " · " + original}\n双击或右键重命名，留空恢复原标题`}
      onClick={onPick}
      onDoubleClick={() => setInitial(name)}
      onContextMenu={(e) => {
        e.preventDefault();
        setInitial(name);
      }}
      onKeyDown={(e) => {
        if (e.key === "F2") {
          e.preventDefault();
          setInitial(name);
        }
      }}
    >
      {isTermTab(tab) && <Icon name="terminal" size={13} />}
      {isWebTab(tab) && <Icon name="globe" size={13} />}
      <span>{name}</span>
    </button>
  );
}

export function TabRow({ dock, tabs, active, narrow, onCloseTask }: { dock: DockId; tabs: TabId[]; active: TabId | null; narrow: boolean; onCloseTask?: () => void }) {
  const dragging = useDrag();
  const labels = useLabels();
  const row = useRef<HTMLDivElement>(null);
  // A drag ends in a click on whatever it let go over: that click is not a pick.
  const dragged = useRef(false);
  // A page's title arrives after its tab does and widens it; the active tab keeps the row scrolled
  // to it then too, not only when it changed.
  const activeName = active ? labels(active).name : "";
  // The row scrolls sideways; with more tabs than fit, the active one can end up out of sight
  // (the right dock's own tabs fill it before a browser tab opens). Bring it back on a change.
  useEffect(() => {
    const strip = row.current;
    if (!strip || !active) return;
    const el = [...strip.querySelectorAll<HTMLElement>("[data-tab]")].find((t) => t.dataset.tab === active);
    el?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [active, activeName, tabs.length]);
  // A mouse with only a vertical wheel can still reach every tab. Leave trackpad swipes
  // and browser zoom alone.
  useEffect(() => {
    const el = row.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.deltaX || !e.deltaY || el.scrollWidth <= el.clientWidth) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientWidth : 1;
      el.scrollLeft += e.deltaY * unit;
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);
  const shut = (tab: TabId) => {
    if (isTermTab(tab)) return closeTerminal(tab);
    if (isWebTab(tab)) return closeBrowserTab(tab);
    shutTab(tab);
    if (tab === "task") onCloseTask?.();
  };
  const items = tabs.map((tab) => {
    const { name, original } = labels(tab);
    return (
      <div
        key={tab}
        data-tab={tab}
        className={`dock-tab ${tab === active ? "active" : ""} ${dragging?.tab === tab ? "dragged" : ""}`}
        onPointerDown={(e) => {
          dragged.current = false;
          if (!narrow && !(e.target as Element).closest(".dock-tab-x, input")) startDrag(e, tab, () => (dragged.current = true));
        }}
        onAuxClick={(e) => {
          if (e.button === 1 && !(e.target instanceof HTMLInputElement)) shut(tab);
        }}
      >
        <TabLabel
          tab={tab}
          name={name}
          original={original}
          active={tab === active}
          onPick={() => {
            if (!dragged.current) pickTab(dock, tab);
          }}
        />
        <button type="button" className="dock-tab-x" onClick={() => shut(tab)} title={`关闭${name}`} aria-label={`关闭${name}`}>
          <Icon name="close" size={12} />
        </button>
      </div>
    );
  });
  return (
    <>
      <div className="tab-strip">
        <div className="tab-row" role="tablist" data-tabstrip={narrow ? undefined : dock} ref={row}>
          <div className="dock-tabs">{items}</div>
        </div>
        <ScrollThumb scroller={row} horizontal />
      </div>
      <AddTab dock={dock} />
    </>
  );
}

/** + : a new terminal, a new browser tab, and what has no tab now. */
function AddTab({ dock }: { dock: DockId }) {
  const { state } = useLayout();
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const closed = closedKinds(state.docks);
  const closedExt = closedExtTabs();
  const canTerminal = terminalsAvailable() && !!useTerminalScope();
  const canBrowser = browserAvailable();
  useEffect(() => {
    if (!at) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setAt(null);
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [at]);
  const rows = closed.length + closedExt.length + (canTerminal ? 1 : 0) + 1;
  return (
    <div className="dock-add" ref={ref}>
      <button
        type="button"
        className="ghost icon"
        title="打开标签"
        aria-label="打开标签"
        aria-haspopup="menu"
        aria-expanded={!!at}
        onClick={(e) => {
          if (at) return setAt(null);
          const box = e.currentTarget.getBoundingClientRect();
          setAt({ left: Math.min(box.left, window.innerWidth - 160), top: dock === "bottom" ? box.top - 8 - 36 * rows : box.bottom + 4 });
        }}
      >
        <Icon name="plus" size={15} />
      </button>
      {at && (
        <div className="menu" role="menu" style={{ left: at.left, top: at.top, right: "auto", bottom: "auto" }}>
          <button
            type="button"
            role="menuitem"
            className={`menu-item ${canBrowser ? "" : "disabled"}`}
            aria-disabled={!canBrowser}
            title={canBrowser ? "在这个标签栏新开一个浏览器标签" : "这个窗口没有内置浏览器：在 CrossAgents 窗口里打开这个页面才能新建浏览器标签"}
            onClick={() => {
              if (!canBrowser) return;
              setAt(null);
              newBrowserTab(dock);
            }}
          >
            <span className="menu-icon">
              <Icon name="globe" size={14} />
            </span>
            <span className="menu-text">
              <span className="menu-label">新建浏览器标签</span>
              {!canBrowser && <span className="menu-sub">这个窗口没有内置浏览器</span>}
            </span>
          </button>
          {canTerminal && (
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => {
                setAt(null);
                void newTerminal(dock);
              }}
            >
              <span className="menu-icon">
                <Icon name="terminal" size={14} />
              </span>
              <span className="menu-text">
                <span className="menu-label">新建终端</span>
              </span>
            </button>
          )}
          {closed.map((p) => (
            <button
              type="button"
              key={p.kind}
              role="menuitem"
              className="menu-item"
              onClick={() => {
                setAt(null);
                // Opens here rather than wherever a new tab would go by default.
                dropTab(p.kind, dock);
                openTool(p.kind);
              }}
            >
              <span className="menu-text">
                <span className="menu-label">{p.label}</span>
              </span>
            </button>
          ))}
          {closedExt.map(({ tab, label }) => (
            <button
              type="button"
              key={tab}
              role="menuitem"
              className="menu-item"
              onClick={() => {
                setAt(null);
                // Reopens an extension tab the person closed; it comes to the front here.
                openExtTab(tab, dock);
              }}
            >
              <span className="menu-text">
                <span className="menu-label">{label}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** While a tab is dragged: where it would land, and the tab under the pointer. */
export function TabDragLayer() {
  const d = useDrag();
  const labels = useLabels();
  if (!d) return null;
  const zone = d.drop?.zone;
  return (
    <>
      {zone && d.drop?.marker === undefined && <div className="drop-zone" style={{ left: zone.left, top: zone.top, width: zone.right - zone.left, height: zone.bottom - zone.top }} />}
      {zone && d.drop?.marker !== undefined && <div className="drop-marker" style={{ left: d.drop.marker - 1, top: zone.top + 6, height: zone.bottom - zone.top - 12 }} />}
      <div className="tab-ghost" style={{ left: d.x, top: d.y }}>
        {labels(d.tab).name}
      </div>
    </>
  );
}
