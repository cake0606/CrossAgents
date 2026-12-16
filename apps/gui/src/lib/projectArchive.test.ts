import assert from "node:assert/strict";
import { test } from "node:test";
import type { Agent } from "@bindings/Agent";
import {
  preArchivedRecruitRoots,
  runBatchArchive,
  selectSafeIdleArchiveTargets,
  undoBatchArchive,
} from "./projectArchive.ts";

function makeAgent(id: string, opts: { archived?: boolean; spawnedBy?: string } = {}): Agent {
  return {
    id,
    name: id,
    home: "/repo",
    cwd: "/repo",
    created_at: "2026-01-01T00:00:00Z",
    archived_at: opts.archived ? "2026-01-02T00:00:00Z" : null,
    status: "idle",
    config: opts.spawnedBy ? { spawned_by_agent: opts.spawnedBy } : {},
    profile: { title: null },
  } as unknown as Agent;
}

/** Simulates Hub `Runtime::archive`, which cascades archived state to all recursive recruits. */
function makeCascadingHub(initial: Agent[]) {
  const state = new Map(initial.map((a) => [a.id, Boolean(a.archived_at)]));
  const children = new Map<string, string[]>();
  for (const a of initial) {
    const p = (a.config as Record<string, unknown>)?.spawned_by_agent;
    if (typeof p === "string") {
      children.set(p, [...(children.get(p) ?? []), a.id]);
    }
  }
  const archiveAgent = async (id: string, archived: boolean) => {
    const queue = [id];
    const seen = new Set<string>();
    while (queue.length) {
      const cur = queue.shift()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      state.set(cur, archived);
      for (const c of children.get(cur) ?? []) queue.push(c);
    }
  };
  return { state, archiveAgent };
}

test("undo of project archive preserves previously-archived recruits", async () => {
  const snapshot = [
    makeAgent("lead"),
    makeAgent("old-helper", { archived: true, spawnedBy: "lead" }),
    makeAgent("old-grand", { archived: true, spawnedBy: "old-helper" }),
    makeAgent("active-helper", { spawnedBy: "lead" }),
    makeAgent("other-lead"),
  ];
  const hub = makeCascadingHub(snapshot);

  const result = await runBatchArchive(
    snapshot,
    ["lead", "active-helper", "other-lead"],
    ["w1"],
    hub.archiveAgent,
    async () => {},
  );
  assert.deepEqual(result.succeededAgentIds, ["lead", "active-helper", "other-lead"]);
  assert.deepEqual(result.failedAgentIds, []);
  assert.deepEqual(result.preArchivedRoots, ["old-helper"]);
  assert.equal(hub.state.get("lead"), true);
  assert.equal(hub.state.get("active-helper"), true);
  assert.equal(hub.state.get("old-helper"), true);

  const undo = await undoBatchArchive(result, hub.archiveAgent, async () => {});
  assert.equal(undo.failedCount, 0);
  assert.equal(hub.state.get("lead"), false);
  assert.equal(hub.state.get("active-helper"), false);
  assert.equal(hub.state.get("other-lead"), false);
  assert.equal(hub.state.get("old-helper"), true, "pre-archived recruit must stay archived");
  assert.equal(hub.state.get("old-grand"), true, "pre-archived grand-recruit must stay archived");
});

test("partial failures track exact succeeded/failed subsets and undo only succeeded items", async () => {
  const snapshot = [makeAgent("a1"), makeAgent("a2")];
  const calls: Array<[string, boolean]> = [];

  const result = await runBatchArchive(
    snapshot,
    ["a1", "a2"],
    ["w1", "w2"],
    async (id, archived) => {
      calls.push([`agent:${id}`, archived]);
      if (id === "a2") throw new Error("boom");
    },
    async (id, archived) => {
      calls.push([`work:${id}`, archived]);
      if (id === "w1") throw new Error("boom");
    },
  );

  assert.deepEqual(result.succeededAgentIds, ["a1"]);
  assert.deepEqual(result.failedAgentIds, ["a2"]);
  assert.deepEqual(result.succeededWorkIds, ["w2"]);
  assert.deepEqual(result.failedWorkIds, ["w1"]);

  calls.length = 0;
  const undo = await undoBatchArchive(
    result,
    async (id, archived) => {
      calls.push([`agent:${id}`, archived]);
    },
    async (id, archived) => {
      calls.push([`work:${id}`, archived]);
    },
  );
  assert.equal(undo.failedCount, 0);
  assert.deepEqual(calls, [
    ["agent:a1", false],
    ["work:w2", false],
  ]);
});

test("preArchivedRecruitRoots handles cycles and active child beneath pre-archived parent", async () => {
  const snapshot = [
    makeAgent("root"),
    makeAgent("archived-mid", { archived: true, spawnedBy: "root" }),
    makeAgent("active-leaf", { spawnedBy: "archived-mid" }),
  ];
  const { preArchivedRoots, postReArchiveRestoreIds } = preArchivedRecruitRoots(snapshot, [
    "root",
    "active-leaf",
  ]);
  assert.deepEqual(preArchivedRoots, ["archived-mid"]);
  assert.deepEqual(postReArchiveRestoreIds, ["active-leaf"]);

  const hub = makeCascadingHub(snapshot);
  const res = await runBatchArchive(
    snapshot,
    ["root", "active-leaf"],
    [],
    hub.archiveAgent,
    async () => {},
  );
  await undoBatchArchive(res, hub.archiveAgent, async () => {});
  assert.equal(hub.state.get("root"), false);
  assert.equal(hub.state.get("archived-mid"), true);
  assert.equal(hub.state.get("active-leaf"), false);
});

test("selectSafeIdleArchiveTargets excludes idle leads with busy, pinned, or queued recruits", () => {
  const all = [
    makeAgent("idle-lead-with-busy-child"),
    makeAgent("busy-child", { spawnedBy: "idle-lead-with-busy-child" }),
    makeAgent("idle-lead-with-deep-pinned"),
    makeAgent("mid-idle", { spawnedBy: "idle-lead-with-deep-pinned" }),
    makeAgent("pinned-grand", { spawnedBy: "mid-idle" }),
    makeAgent("idle-lead-with-archived-busy"),
    makeAgent("archived-child", { archived: true, spawnedBy: "idle-lead-with-archived-busy" }),
    makeAgent("truly-idle"),
  ];
  const protectedIds = new Set(["busy-child", "pinned-grand", "archived-child"]);
  const safe = selectSafeIdleArchiveTargets(
    all,
    all.filter((a) => !a.archived_at),
    (a) => protectedIds.has(a.id),
  );
  assert.deepEqual(
    safe.map((a) => a.id),
    ["idle-lead-with-archived-busy", "truly-idle"],
  );
});
