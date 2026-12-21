// Focus Mode reactive store & Vim/tmux-style Alt-key pane navigation controller.

import { useSyncExternalStore } from "react";
import {
  addFocusId,
  cycleFocusPane,
  effectiveSide,
  flipFocusPair,
  mergeLegacyPinnedSessions,
  nextAttentionId,
  openFocusTarget,
  removeFocusId,
  reorderFocusIds,
  seedFocusIds,
  selectFocusSlot,
  swapPaneState,
  toggleFocusId,
  toggleSplitState,
  toggleZoomState,
  type PaneSide,
  type PaneSlot,
  type PaneTransition,
  type ZoomBackup,
} from "./lib/focus";
import { focusSession, focusedOf, layoutNow, setBeside } from "./panes";
import { isSidebarHidden, setSidebarHidden } from "./titlebar";

const STORAGE_KEY = "crossagents.focus";
const LEGACY_PINNED_KEY = "crossagents.pinned";

export type FocusState = {
  active: boolean;
  ids: string[];
  prevSidebarHidden: boolean | null;
  zoomBackup: ZoomBackup | null;
  toast: string | null;
};

type PersistedFocus = {
  active?: boolean;
  ids?: string[];
  prevSidebarHidden?: boolean | null;
};

export const FOCUS_SHORTCUTS: readonly [string, string][] = [
  ["Alt+F", "进入 / 退出聚焦模式（专注查看置顶会话）"],
  ["Alt+A", "置顶 / 取消置顶当前会话（同步到聚焦栏）"],
  ["Alt+H / Alt+L", "焦点切到左栏 / 右栏并聚焦输入框"],
  ["Alt+1 ~ Alt+9", "在当前栏打开第 N 个置顶会话（已在另一栏则跳过去）"],
  ["Alt+J / Alt+K", "当前栏轮换下一个 / 上一个屏外置顶会话"],
  ["Alt+Z", "放大当前焦点栏 ↔ 恢复双栏（tmux zoom）"],
  ["Alt+V", "开 / 关左右双栏"],
  ["Alt+S", "左右两栏互换位置"],
  ["Alt+W", "整对翻页（如 [1|2] ↔ [3|4]）"],
  ["Alt+N", "跳到下一个等你处理 / 出错 / 新完成的置顶会话"],
];

function loadPersisted(): PersistedFocus {
  let active = false;
  let ids: string[] = [];
  let prevSidebarHidden: boolean | null = null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as PersistedFocus;
      if (parsed && typeof parsed === "object") {
        active = Boolean(parsed.active);
        ids = Array.isArray(parsed.ids) ? parsed.ids.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
        prevSidebarHidden = typeof parsed.prevSidebarHidden === "boolean" ? parsed.prevSidebarHidden : null;
      }
    }
  } catch {
    // Ignore storage read errors.
  }

  try {
    const rawLegacy = localStorage.getItem(LEGACY_PINNED_KEY);
    if (rawLegacy) {
      const parsedLegacy = JSON.parse(rawLegacy);
      if (Array.isArray(parsedLegacy)) {
        const legacyKeys = parsedLegacy.filter((x): x is string => typeof x === "string");
        const merged = mergeLegacyPinnedSessions(ids, legacyKeys);
        if (merged.migrated) {
          ids = merged.ids;
          localStorage.setItem(STORAGE_KEY, JSON.stringify({ active, ids, prevSidebarHidden }));
          localStorage.setItem(LEGACY_PINNED_KEY, JSON.stringify(merged.remainingLegacyPins));
        }
      }
    }
  } catch {
    // Ignore legacy migration errors.
  }

  return { active, ids, prevSidebarHidden };
}

const initial = loadPersisted();
let state: FocusState = {
  active: Boolean(initial.active),
  ids: initial.ids ?? [],
  prevSidebarHidden: initial.prevSidebarHidden ?? null,
  zoomBackup: null,
  toast: null,
};

const listeners = new Set<() => void>();
let toastTimer: ReturnType<typeof setTimeout> | undefined;

function emit(next: FocusState, persist = true) {
  state = next;
  if (persist) {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          active: state.active,
          ids: state.ids,
          prevSidebarHidden: state.prevSidebarHidden,
        }),
      );
    } catch {
      // Ignore storage failures.
    }
  }
  listeners.forEach((l) => l());
}

export function flashFocusToast(message: string) {
  clearTimeout(toastTimer);
  emit({ ...state, toast: message }, false);
  toastTimer = setTimeout(() => {
    emit({ ...state, toast: null }, false);
  }, 2400);
}

export function clearFocusToast() {
  clearTimeout(toastTimer);
  if (state.toast) emit({ ...state, toast: null }, false);
}

export function useFocus(): FocusState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

export function focusNow(): FocusState {
  return state;
}

/** Reads the primary session id from the current hash route (`#/s/<id>`). */
export function currentPrimarySession(): string | null {
  const parts = window.location.hash
    .replace(/^#\/?/, "")
    .split("/")
    .filter(Boolean)
    .map(decodeURIComponent);
  return parts[0] === "s" && parts[1] ? parts[1] : null;
}

/** Reads the currently visible left/right session panes and which side holds focus. */
export function currentPaneSlot(): PaneSlot {
  const primary = currentPrimarySession();
  const layout = layoutNow();
  const beside = layout.state.beside && layout.state.beside !== primary ? layout.state.beside : null;
  const focused = primary ? focusedOf(primary, beside, layout.focus) : null;
  const side: PaneSide = beside && focused === beside ? "beside" : "primary";
  return { primary, beside, side };
}

/** Returns the agent ID of the currently focused session pane, if on a session route. */
export function currentFocusedSession(): string | null {
  const slot = currentPaneSlot();
  if (!slot.primary) return null;
  return slot.side === "beside" && slot.beside ? slot.beside : slot.primary;
}

/** Focuses the composer textarea in the target pane after layout/mount settles. */
export function focusComposerOn(side: PaneSide, split: boolean) {
  const attempt = () => {
    const selector = split
      ? side === "beside"
        ? ".split-beside .composer textarea"
        : ".split-primary .composer textarea"
      : ".main .pane .composer textarea";
    const el = document.querySelector<HTMLTextAreaElement>(selector);
    if (el && !el.disabled) {
      el.focus();
      return true;
    }
    return false;
  };
  requestAnimationFrame(() => {
    if (!attempt()) {
      requestAnimationFrame(() => {
        attempt();
      });
    }
  });
}

function applyTransition(next: PaneTransition, clearZoom = false) {
  const prevPrimary = currentPrimarySession();
  if (clearZoom && state.zoomBackup) {
    emit({ ...state, zoomBackup: null }, false);
  }
  setBeside(next.beside);
  if (prevPrimary !== next.primary) {
    window.location.hash = `/s/${encodeURIComponent(next.primary)}`;
  }
  const focusedId = next.side === "beside" && next.beside ? next.beside : next.primary;
  focusSession(focusedId);
  focusComposerOn(next.side, !!next.beside);
}

/** Adds an agent to the focus list. */
export function addToFocus(id: string) {
  const ids = addFocusId(state.ids, id);
  if (ids.length === state.ids.length) return;
  emit({ ...state, ids });
}

/** Adds multiple agents to the focus list at once (preserving order, deduplicated). */
export function addManyToFocus(newIds: readonly string[]): number {
  let ids = state.ids;
  for (const id of newIds) ids = addFocusId(ids, id);
  const added = ids.length - state.ids.length;
  if (added > 0) emit({ ...state, ids });
  return added;
}

/** Removes an agent from the focus list (does not archive or stop the session). */
export function removeFromFocus(id: string) {
  const ids = removeFocusId(state.ids, id);
  if (ids.length === state.ids.length) return;
  emit({ ...state, ids });
}

/** Toggles an agent in/out of the unified pinned/focus list and shows brief status feedback. */
export function toggleInFocus(id: string, label?: string): boolean {
  const res = toggleFocusId(state.ids, id);
  emit({ ...state, ids: res.ids });
  const who = label ? `「${label}」` : "当前会话";
  flashFocusToast(res.added ? `已置顶：${who}（${res.ids.length}，聚焦模式同步）` : `已取消置顶：${who}`);
  return res.added;
}

/** Reorders items inside the focus bar via drag and drop. */
export function reorderFocus(fromId: string, toId: string, after = false) {
  const ids = reorderFocusIds(state.ids, fromId, toId, after);
  emit({ ...state, ids });
}

/** Filters focus IDs against currently existing, non-archived agent IDs. */
export function liveFocusIds(validIds?: ReadonlySet<string>): string[] {
  if (!validIds) return state.ids;
  return state.ids.filter((id) => validIds.has(id));
}

/** Enters Focus Mode, seeding with open panes if empty, hiding sidebar, and opening up to 2 panes. */
export function enterFocusMode(validIds?: ReadonlySet<string>) {
  const slot = currentPaneSlot();
  const prevSidebarHidden = state.active ? state.prevSidebarHidden : isSidebarHidden();
  let ids = state.ids;
  if (validIds) ids = ids.filter((id) => validIds.has(id));
  ids = seedFocusIds(ids, slot.primary, slot.beside);

  emit({ ...state, active: true, ids, prevSidebarHidden });
  setSidebarHidden(true);

  if (ids.length > 0) {
    const primaryInFocus = slot.primary && ids.includes(slot.primary);
    const besideInFocus = slot.beside && ids.includes(slot.beside);
    if (!primaryInFocus) {
      applyTransition({ primary: ids[0], beside: ids[1] ?? null, side: "primary" }, true);
    } else if (!besideInFocus && !slot.beside && ids.length >= 2) {
      const second = ids.find((id) => id !== slot.primary) ?? null;
      applyTransition({ primary: slot.primary!, beside: second, side: "primary" }, true);
    } else {
      focusComposerOn(effectiveSide(slot), !!slot.beside);
    }
  }
  flashFocusToast(ids.length > 0 ? `聚焦模式已开启（${ids.length} 个置顶会话 · Alt+H/L 切栏）` : "聚焦模式已开启 · 置顶会话或按 Alt+A 加入");
}

/** Exits Focus Mode and restores the sidebar to its state prior to entering Focus Mode. */
export function exitFocusMode() {
  if (!state.active) return;
  const restoreHidden = state.prevSidebarHidden;
  emit({ ...state, active: false, prevSidebarHidden: null, zoomBackup: null });
  if (restoreHidden !== null) setSidebarHidden(restoreHidden);
  flashFocusToast("已退出聚焦模式");
}

/** Toggles Focus Mode (Alt+f). */
export function toggleFocusMode(validIds?: ReadonlySet<string>) {
  if (state.active) exitFocusMode();
  else enterFocusMode(validIds);
}

/** Switches focus to left or right pane (Alt+h / Alt+l). */
export function focusPaneSide(targetSide: PaneSide) {
  const slot = currentPaneSlot();
  if (!slot.primary) return;

  // If zoomed, pressing Alt+h or Alt+l unzooms directly into that pane (smooth tmux workflow).
  if (!slot.beside && state.zoomBackup) {
    const res = toggleZoomState(slot, state.zoomBackup);
    if (res) {
      emit({ ...state, zoomBackup: null }, false);
      applyTransition({ ...res.next, side: targetSide });
      return;
    }
  }

  if (!slot.beside) {
    focusSession(slot.primary);
    focusComposerOn("primary", false);
    return;
  }

  const targetId = targetSide === "beside" ? slot.beside : slot.primary;
  focusSession(targetId);
  focusComposerOn(targetSide, true);
}

/** Opens the N-th focused task (0-based, Alt+1..9) or a specific focused agent ID. */
export function openFocusedIndex(index: number, validIds?: ReadonlySet<string>, forceOpposite = false) {
  const ids = liveFocusIds(validIds);
  const slot = currentPaneSlot();
  const next = forceOpposite
    ? ids[index]
      ? openFocusTarget(ids[index], slot, true)
      : null
    : selectFocusSlot(ids, index, slot);
  if (!next) return;
  applyTransition(next, forceOpposite);
}

/** Opens a specific session ID from the FocusBar click. */
export function openFocusedId(id: string, forceOpposite = false) {
  const slot = currentPaneSlot();
  const next = openFocusTarget(id, slot, forceOpposite);
  if (!next) return;
  applyTransition(next, forceOpposite);
}

/** Cycles the active pane through off-screen focused tasks (Alt+j / Alt+k). */
export function cycleActivePane(dir: 1 | -1, validIds?: ReadonlySet<string>) {
  const ids = liveFocusIds(validIds);
  const next = cycleFocusPane(ids, dir, currentPaneSlot());
  if (!next) return;
  applyTransition(next);
}

/** Flips both panes to the next pair of focused tasks (Alt+w). */
export function flipActivePair(validIds?: ReadonlySet<string>) {
  const ids = liveFocusIds(validIds);
  const next = flipFocusPair(ids, currentPaneSlot());
  if (!next) {
    flashFocusToast("至少需要 2 个置顶会话才能整对翻页");
    return;
  }
  applyTransition(next, true);
}

/** Toggles tmux-style zoom on the active pane (Alt+z). */
export function togglePaneZoom() {
  const slot = currentPaneSlot();
  const res = toggleZoomState(slot, state.zoomBackup);
  if (!res) {
    flashFocusToast("当前为单栏模式（按 Alt+V 开启双栏）");
    return;
  }
  emit({ ...state, zoomBackup: res.backup }, false);
  applyTransition(res.next);
  flashFocusToast(res.zoomed ? "已放大当前栏（Alt+Z 恢复双栏）" : "已恢复左右双栏");
}

/** Toggles vertical split (Alt+v). */
export function toggleVerticalSplit(validIds?: ReadonlySet<string>) {
  const ids = liveFocusIds(validIds);
  const slot = currentPaneSlot();
  const next = toggleSplitState(ids, slot);
  if (!next) {
    flashFocusToast("需要至少 2 个置顶会话才能开启双栏");
    return;
  }
  applyTransition(next, true);
}

/** Swaps left and right panes (Alt+s). */
export function swapSplitPanes() {
  const next = swapPaneState(currentPaneSlot());
  if (!next) {
    flashFocusToast("当前为单栏模式，无法左右互换");
    return;
  }
  applyTransition(next, true);
}

/** Jumps to the next focused task needing attention (Alt+n). */
export function jumpToNextAttention(priorityOf: (id: string) => number, validIds?: ReadonlySet<string>) {
  const ids = liveFocusIds(validIds);
  const active = currentFocusedSession();
  const target = nextAttentionId(ids, priorityOf, active);
  if (!target) {
    flashFocusToast("置顶会话目前没有待处理或新完成的通知");
    return;
  }
  const next = openFocusTarget(target, currentPaneSlot());
  if (next) applyTransition(next);
}

/** True when keyboard focus is inside a built-in xterm terminal (so Vim/tmux inside xterm keeps Alt keys). */
export function isInTerminal(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest(".xterm, .term-host");
}
