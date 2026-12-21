import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addFocusId,
  cycleFocusPane,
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
} from "./focus.ts";

test("focus list add, remove, toggle, reorder, and seed stay deduplicated and ordered", () => {
  assert.deepEqual(addFocusId(["a", "b"], "c"), ["a", "b", "c"]);
  assert.deepEqual(addFocusId(["a", "b"], "a"), ["a", "b"]);
  assert.deepEqual(removeFocusId(["a", "b", "c"], "b"), ["a", "c"]);
  assert.deepEqual(toggleFocusId(["a", "b"], "c"), { ids: ["a", "b", "c"], added: true });
  assert.deepEqual(toggleFocusId(["a", "b"], "a"), { ids: ["b"], added: false });
  assert.deepEqual(reorderFocusIds(["a", "b", "c", "d"], "d", "b", false), ["a", "d", "b", "c"]);
  assert.deepEqual(reorderFocusIds(["a", "b", "c", "d"], "a", "c", true), ["b", "c", "a", "d"]);
  assert.deepEqual(seedFocusIds([], "a", "b"), ["a", "b"]);
  assert.deepEqual(seedFocusIds([], "a", "a"), ["a"]);
  assert.deepEqual(seedFocusIds(["x"], "a", "b"), ["x"]);
});

test("selectFocusSlot jumps to opposite pane instead of duplicating and replaces active pane otherwise", () => {
  const ids = ["t1", "t2", "t3", "t4"];
  // Showing [t1 | t2], focused left -> selecting t2 jumps focus to right without duplicating.
  assert.deepEqual(
    selectFocusSlot(ids, 1, { primary: "t1", beside: "t2", side: "primary" }),
    { primary: "t1", beside: "t2", side: "beside" },
  );
  // Showing [t1 | t2], focused right -> selecting t3 replaces right pane only.
  assert.deepEqual(
    selectFocusSlot(ids, 2, { primary: "t1", beside: "t2", side: "beside" }),
    { primary: "t1", beside: "t3", side: "beside" },
  );
  // Showing [t1 | t2], focused left -> selecting t4 replaces left pane only.
  assert.deepEqual(
    selectFocusSlot(ids, 3, { primary: "t1", beside: "t2", side: "primary" }),
    { primary: "t4", beside: "t2", side: "primary" },
  );
  // Force opposite opens target into the other pane.
  assert.deepEqual(
    openFocusTarget("t3", { primary: "t1", beside: null, side: "primary" }, true),
    { primary: "t1", beside: "t3", side: "beside" },
  );
});

test("cycleFocusPane (Alt+j / Alt+k) rotates active pane while skipping opposite pane", () => {
  const ids = ["t1", "t2", "t3", "t4"];
  // Left pinned at t1, right cycles t2 -> t3 -> t4 -> t2.
  const s1 = cycleFocusPane(ids, 1, { primary: "t1", beside: "t2", side: "beside" });
  assert.deepEqual(s1, { primary: "t1", beside: "t3", side: "beside" });
  const s2 = cycleFocusPane(ids, 1, s1!);
  assert.deepEqual(s2, { primary: "t1", beside: "t4", side: "beside" });
  const s3 = cycleFocusPane(ids, 1, s2!);
  assert.deepEqual(s3, { primary: "t1", beside: "t2", side: "beside" });
  // Reverse (Alt+k) goes t2 -> t4.
  const back = cycleFocusPane(ids, -1, s3!);
  assert.deepEqual(back, { primary: "t1", beside: "t4", side: "beside" });
});

test("flipFocusPair (Alt+w) pages cleanly between [1|2] and [3|4], and handles 3 tasks", () => {
  const four = ["t1", "t2", "t3", "t4"];
  const page2 = flipFocusPair(four, { primary: "t1", beside: "t2", side: "beside" });
  assert.deepEqual(page2, { primary: "t3", beside: "t4", side: "beside" });
  const page1 = flipFocusPair(four, page2!);
  assert.deepEqual(page1, { primary: "t1", beside: "t2", side: "beside" });

  const three = ["t1", "t2", "t3"];
  const r1 = flipFocusPair(three, { primary: "t1", beside: "t2", side: "primary" });
  assert.deepEqual(r1, { primary: "t3", beside: "t1", side: "primary" });
});

test("toggleZoomState (Alt+z) zooms active pane and restores split with focus intact", () => {
  const zoomed = toggleZoomState({ primary: "t1", beside: "t2", side: "beside" }, null);
  assert.deepEqual(zoomed, {
    next: { primary: "t2", beside: null, side: "primary" },
    backup: { primary: "t1", beside: "t2", side: "beside" },
    zoomed: true,
  });
  // Unzooming restores [t1 | t2] focused on right.
  const restored = toggleZoomState(zoomed!.next, zoomed!.backup);
  assert.deepEqual(restored, {
    next: { primary: "t1", beside: "t2", side: "beside" },
    backup: null,
    zoomed: false,
  });
  // Switching to t3 while zoomed and then unzooming keeps t3 on the focused side with t1 parked on the left.
  const switchedRestore = toggleZoomState({ primary: "t3", beside: null, side: "primary" }, zoomed!.backup);
  assert.deepEqual(switchedRestore, {
    next: { primary: "t1", beside: "t3", side: "beside" },
    backup: null,
    zoomed: false,
  });
});

test("toggleSplitState (Alt+v) and swapPaneState (Alt+s)", () => {
  const ids = ["t1", "t2", "t3"];
  assert.deepEqual(
    toggleSplitState(ids, { primary: "t1", beside: null, side: "primary" }),
    { primary: "t1", beside: "t2", side: "beside" },
  );
  assert.deepEqual(
    toggleSplitState(ids, { primary: "t1", beside: "t2", side: "beside" }),
    { primary: "t2", beside: null, side: "primary" },
  );
  assert.deepEqual(
    swapPaneState({ primary: "t1", beside: "t2", side: "primary" }),
    { primary: "t2", beside: "t1", side: "beside" },
  );
});

test("nextAttentionId (Alt+n) prioritizes highest urgency and cycles across ties", () => {
  const ids = ["t1", "t2", "t3", "t4"];
  const pri = (id: string) => ({ t1: 1, t2: 3, t3: 0, t4: 3 })[id] ?? 0;
  assert.equal(nextAttentionId(ids, pri, "t1"), "t2");
  assert.equal(nextAttentionId(ids, pri, "t2"), "t4");
  assert.equal(nextAttentionId(ids, pri, "t4"), "t2");
  assert.equal(nextAttentionId(ids, () => 0, "t1"), null);
});

test("mergeLegacyPinnedSessions migrates s: pins into ordered focus list and keeps run: pins", () => {
  const res = mergeLegacyPinnedSessions(["a", "b"], ["s:b", "run:r1", "s:c", "s:a", "run:r2"]);
  assert.deepEqual(res, {
    ids: ["a", "b", "c"],
    remainingLegacyPins: ["run:r1", "run:r2"],
    migrated: true,
  });

  const noop = mergeLegacyPinnedSessions(["a"], ["run:r1"]);
  assert.deepEqual(noop, {
    ids: ["a"],
    remainingLegacyPins: ["run:r1"],
    migrated: false,
  });
});
