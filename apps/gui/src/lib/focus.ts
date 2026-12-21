// Pure state transitions for Focus Mode and Vim/tmux-style split-pane navigation.
// Zero DOM or React dependencies so every edge case is unit-tested directly.

export type PaneSide = "primary" | "beside";

export type PaneSlot = {
  primary: string | null;
  beside: string | null;
  side: PaneSide;
};

export type ZoomBackup = {
  primary: string;
  beside: string;
  side: PaneSide;
};

export type PaneTransition = {
  primary: string;
  beside: string | null;
  side: PaneSide;
};

/** Adds `id` to the end of `ids` if not already present. */
export function addFocusId(ids: readonly string[], id: string): string[] {
  const clean = id.trim();
  if (!clean || ids.includes(clean)) return [...ids];
  return [...ids, clean];
}

/**
 * Migrates legacy `crossagents.pinned` session keys (`s:<id>`) into the unified ordered
 * pinned/focus session list while keeping non-session pins (such as `run:<id>`) untouched.
 */
export function mergeLegacyPinnedSessions(
  focusIds: readonly string[],
  legacyPinnedKeys: readonly string[],
): { ids: string[]; remainingLegacyPins: string[]; migrated: boolean } {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of focusIds) {
    const clean = raw.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      ids.push(clean);
    }
  }
  const remainingLegacyPins: string[] = [];
  let migrated = false;
  for (const key of legacyPinnedKeys) {
    if (key.startsWith("s:")) {
      migrated = true;
      const clean = key.slice(2).trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        ids.push(clean);
      }
    } else {
      remainingLegacyPins.push(key);
    }
  }
  return { ids, remainingLegacyPins, migrated };
}

/** Removes `id` from `ids`. */
export function removeFocusId(ids: readonly string[], id: string): string[] {
  if (!ids.includes(id)) return [...ids];
  return ids.filter((x) => x !== id);
}

/** Toggles `id` in `ids` and reports whether it was added. */
export function toggleFocusId(ids: readonly string[], id: string): { ids: string[]; added: boolean } {
  const clean = id.trim();
  if (!clean) return { ids: [...ids], added: false };
  if (ids.includes(clean)) return { ids: ids.filter((x) => x !== clean), added: false };
  return { ids: [...ids, clean], added: true };
}

/** Reorders `ids` by moving `fromId` before (or `after`) `toId`. */
export function reorderFocusIds(ids: readonly string[], fromId: string, toId: string, after = false): string[] {
  if (fromId === toId || !ids.includes(fromId) || !ids.includes(toId)) return [...ids];
  const rest = ids.filter((x) => x !== fromId);
  const idx = rest.indexOf(toId);
  rest.splice(after ? idx + 1 : idx, 0, fromId);
  return rest;
}

/** Seeds an empty focus list from currently visible session panes when entering Focus Mode. */
export function seedFocusIds(existing: readonly string[], primary: string | null, beside: string | null): string[] {
  if (existing.length > 0) return [...existing];
  const out: string[] = [];
  if (primary) out.push(primary);
  if (beside && beside !== primary) out.push(beside);
  return out;
}

/** Normalizes `current.side`: if no beside pane is open, the active side is always `primary`. */
export function effectiveSide(current: PaneSlot): PaneSide {
  return current.beside && current.beside !== current.primary && current.side === "beside" ? "beside" : "primary";
}

/**
 * Selects the `index`-th focused task (0-based, for Alt+1..9) into the active pane.
 * - If the target is already open in the opposite pane, jumps focus to that pane instead of duplicating.
 * - If the target is already open in the active pane, keeps layout and focuses it.
 * - Otherwise replaces only the active pane while keeping the opposite pane untouched.
 */
export function selectFocusSlot(ids: readonly string[], index: number, current: PaneSlot): PaneTransition | null {
  const target = ids[index];
  if (!target) return null;
  return openFocusTarget(target, current);
}

/** Opens `target` using the same smart jump/replace semantics as `selectFocusSlot`. */
export function openFocusTarget(target: string, current: PaneSlot, forceOpposite = false): PaneTransition | null {
  if (!target) return null;
  const side = effectiveSide(current);
  const hasSplit = !!(current.primary && current.beside && current.beside !== current.primary);

  if (forceOpposite) {
    if (!current.primary) return { primary: target, beside: null, side: "primary" };
    if (side === "primary") {
      if (target === current.primary) return { primary: current.primary, beside: current.beside, side: "primary" };
      return { primary: current.primary, beside: target, side: "beside" };
    }
    if (target === current.beside) return { primary: current.primary, beside: current.beside, side: "beside" };
    return { primary: target, beside: current.beside, side: "primary" };
  }

  if (target === current.primary) {
    return { primary: current.primary, beside: hasSplit ? current.beside : null, side: "primary" };
  }
  if (hasSplit && target === current.beside) {
    return { primary: current.primary!, beside: current.beside, side: "beside" };
  }
  if (hasSplit && side === "beside") {
    return { primary: current.primary!, beside: target, side: "beside" };
  }
  return { primary: target, beside: hasSplit ? current.beside : null, side: "primary" };
}

/**
 * Cycles the active pane through `ids` (Alt+j / Alt+k), skipping whichever task is already
 * displayed in the opposite pane so the two panes never duplicate.
 */
export function cycleFocusPane(ids: readonly string[], dir: 1 | -1, current: PaneSlot): PaneTransition | null {
  if (ids.length === 0) return null;
  const side = effectiveSide(current);
  const hasSplit = !!(current.primary && current.beside && current.beside !== current.primary);
  const otherId = hasSplit ? (side === "beside" ? current.primary : current.beside) : null;
  const activeId = hasSplit ? (side === "beside" ? current.beside : current.primary) : current.primary;

  const candidates = otherId ? ids.filter((id) => id !== otherId) : [...ids];
  if (candidates.length === 0) return null;

  const curIdx = activeId ? candidates.indexOf(activeId) : -1;
  const nextIdx =
    curIdx === -1
      ? dir === 1
        ? 0
        : candidates.length - 1
      : (curIdx + dir + candidates.length) % candidates.length;
  const picked = candidates[nextIdx];

  if (hasSplit && side === "beside") {
    return { primary: current.primary!, beside: picked, side: "beside" };
  }
  return { primary: picked, beside: hasSplit ? current.beside : null, side: "primary" };
}

/**
 * Flips both panes to the next pair of focused tasks (Alt+w):
 * - For 4 tasks `[1, 2, 3, 4]`: `[1 | 2]` <-> `[3 | 4]`.
 * - For 3 tasks `[1, 2, 3]`: `[1 | 2]` -> `[3 | 1]` -> `[2 | 3]` -> `[1 | 2]`.
 * - For 2 tasks `[1, 2]`: opens `[1 | 2]` if single-pane, or toggles focus side.
 */
export function flipFocusPair(ids: readonly string[], current: PaneSlot): PaneTransition | null {
  if (ids.length < 2) return null;
  const side = effectiveSide(current);
  const hasSplit = !!(current.primary && current.beside && current.beside !== current.primary);

  if (!hasSplit) {
    const first = current.primary && ids.includes(current.primary) ? current.primary : ids[0];
    const second = ids.find((id) => id !== first) ?? ids[1];
    return { primary: first, beside: second, side: "primary" };
  }

  if (ids.length === 2) {
    return { primary: ids[0], beside: ids[1], side: side === "primary" ? "beside" : "primary" };
  }

  const pIdx = current.primary ? ids.indexOf(current.primary) : -1;
  const bIdx = current.beside ? ids.indexOf(current.beside) : -1;

  // Clean aligned pair paging when total is even and current panes are an aligned pair [2k, 2k+1].
  if (ids.length % 2 === 0 && pIdx >= 0 && pIdx % 2 === 0 && bIdx === pIdx + 1) {
    const nextStart = (pIdx + 2) % ids.length;
    return { primary: ids[nextStart], beside: ids[nextStart + 1], side };
  }

  // General case: start from the slot after the furthest visible index, preferring off-screen tasks.
  const anchor = Math.max(pIdx, bIdx);
  const start = anchor >= 0 ? (anchor + 1) % ids.length : 0;
  const rotated = [...ids.slice(start), ...ids.slice(0, start)];
  const offScreen = rotated.filter((id) => id !== current.primary && id !== current.beside);
  const nextPrimary = offScreen[0] ?? rotated[0];
  const nextBeside = offScreen[1] ?? rotated.find((id) => id !== nextPrimary)!;
  return { primary: nextPrimary, beside: nextBeside, side };
}

/**
 * Toggles tmux-style Zoom (Alt+z):
 * - When split: maximizes the active pane and remembers the split in `backup`.
 * - When zoomed (single-pane with `backup`): restores the exact previous split and focus side.
 */
export function toggleZoomState(
  current: PaneSlot,
  backup: ZoomBackup | null,
): { next: PaneTransition; backup: ZoomBackup | null; zoomed: boolean } | null {
  const side = effectiveSide(current);
  const hasSplit = !!(current.primary && current.beside && current.beside !== current.primary);

  if (!hasSplit && backup) {
    // If the user switched to another task while zoomed, keep that task in the focused side
    // and bring back the parked opposite pane (avoiding duplicates).
    const active = current.primary ?? (backup.side === "beside" ? backup.beside : backup.primary);
    const other = backup.side === "beside" ? backup.primary : backup.beside;
    if (other === active) {
      return {
        next: { primary: backup.primary, beside: backup.beside, side: backup.side },
        backup: null,
        zoomed: false,
      };
    }
    const restored: PaneTransition =
      backup.side === "beside"
        ? { primary: other, beside: active, side: "beside" }
        : { primary: active, beside: other, side: "primary" };
    return { next: restored, backup: null, zoomed: false };
  }

  if (hasSplit) {
    const active = side === "beside" ? current.beside! : current.primary!;
    return {
      next: { primary: active, beside: null, side: "primary" },
      backup: { primary: current.primary!, beside: current.beside!, side },
      zoomed: true,
    };
  }

  return null;
}

/**
 * Toggles vertical split (Alt+v):
 * - When split: closes the non-focused pane so the focused pane fills the screen.
 * - When single-pane: opens the next available focused task beside the current one.
 */
export function toggleSplitState(ids: readonly string[], current: PaneSlot): PaneTransition | null {
  const side = effectiveSide(current);
  const hasSplit = !!(current.primary && current.beside && current.beside !== current.primary);

  if (hasSplit) {
    const keep = side === "beside" ? current.beside! : current.primary!;
    return { primary: keep, beside: null, side: "primary" };
  }

  if (!current.primary) {
    if (ids.length === 0) return null;
    return { primary: ids[0], beside: ids[1] ?? null, side: ids[1] ? "beside" : "primary" };
  }

  const next = ids.find((id) => id !== current.primary);
  if (!next) return null;
  return { primary: current.primary, beside: next, side: "beside" };
}

/** Swaps left and right panes (Alt+s), keeping focus on the pane the user was in. */
export function swapPaneState(current: PaneSlot): PaneTransition | null {
  if (!current.primary || !current.beside || current.beside === current.primary) return null;
  const side = effectiveSide(current);
  return {
    primary: current.beside,
    beside: current.primary,
    side: side === "primary" ? "beside" : "primary",
  };
}

/**
 * Picks the next focused task needing attention (Alt+n), prioritizing higher priority values
 * and cycling past `activeId` when multiple tasks share priority.
 */
export function nextAttentionId(
  ids: readonly string[],
  priorityOf: (id: string) => number,
  activeId: string | null,
): string | null {
  const scored = ids.map((id, idx) => ({ id, idx, priority: priorityOf(id) })).filter((x) => x.priority > 0);
  if (scored.length === 0) return null;
  const maxPriority = Math.max(...scored.map((x) => x.priority));
  const top = scored.filter((x) => x.priority === maxPriority);
  if (top.length === 1) return top[0].id;
  const activeIdx = activeId ? ids.indexOf(activeId) : -1;
  return top.find((x) => x.idx > activeIdx)?.id ?? top[0].id;
}
