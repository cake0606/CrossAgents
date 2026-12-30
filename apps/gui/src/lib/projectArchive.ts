import type { Agent } from "@bindings/Agent";

export function recruiterOf(agent: Agent): string | null {
  const by = (agent.config as Record<string, unknown> | null)?.spawned_by_agent;
  return typeof by === "string" && by.length > 0 ? by : null;
}

/**
 * Filters idle-archive candidates so that any agent which is itself protected OR has any
 * unarchived protected recruit (at any depth, cycle-safe) is excluded. Because Hub
 * `Runtime::archive` stops and withdraws queued messages across the entire recruit subtree,
 * archiving an idle lead would otherwise interrupt a busy/pinned/open/queued recruit.
 */
export function selectSafeIdleArchiveTargets(
  allAgents: readonly Agent[],
  candidates: readonly Agent[],
  isProtected: (agent: Agent) => boolean,
): Agent[] {
  const children = new Map<string, Agent[]>();
  for (const agent of allAgents) {
    const parent = recruiterOf(agent);
    if (!parent) continue;
    const list = children.get(parent);
    if (list) list.push(agent);
    else children.set(parent, [agent]);
  }

  const hasProtectedUnarchivedSubtree = (root: Agent): boolean => {
    if (isProtected(root)) return true;
    const seen = new Set<string>([root.id]);
    const stack = [...(children.get(root.id) ?? [])];
    while (stack.length > 0) {
      const child = stack.pop()!;
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      if (!child.archived_at && isProtected(child)) return true;
      for (const grand of children.get(child.id) ?? []) stack.push(grand);
    }
    return false;
  };

  return candidates.filter((a) => !hasProtectedUnarchivedSubtree(a));
}

/**
 * Finds all recruits (recursively, cycle-safe) under `rootIds` that were already archived
 * BEFORE a batch archive ran, so Undo does not accidentally unarchive them when Hub cascades
 * restore across a parent's recruit tree.
 */
export function preArchivedRecruitRoots(
  allAgents: readonly Agent[],
  rootIds: readonly string[],
): { preArchivedRoots: string[]; postReArchiveRestoreIds: string[] } {
  const byId = new Map(allAgents.map((a) => [a.id, a]));
  const children = new Map<string, Agent[]>();
  for (const agent of allAgents) {
    const parent = recruiterOf(agent);
    if (!parent) continue;
    const list = children.get(parent);
    if (list) list.push(agent);
    else children.set(parent, [agent]);
  }

  const rootSet = new Set(rootIds);
  const preArchivedRoots: string[] = [];
  const preArchivedRootSet = new Set<string>();

  // Walk downward from each target root; stop collecting deeper pre-archived children once
  // a pre-archived subtree root is recorded (re-archiving it cascades to its descendants).
  const visited = new Set<string>(rootIds);
  const stack: Array<{ id: string; underPreArchived: boolean }> = rootIds.map((id) => ({
    id,
    underPreArchived: false,
  }));
  const postReArchiveRestoreIds: string[] = [];

  while (stack.length > 0) {
    const { id, underPreArchived } = stack.pop()!;
    for (const child of children.get(id) ?? []) {
      const childArchived = Boolean(child.archived_at);
      if (underPreArchived && rootSet.has(child.id) && !childArchived) {
        postReArchiveRestoreIds.push(child.id);
      }
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      if (childArchived && !rootSet.has(child.id)) {
        if (!underPreArchived) {
          preArchivedRoots.push(child.id);
          preArchivedRootSet.add(child.id);
        }
        stack.push({ id: child.id, underPreArchived: true });
      } else {
        stack.push({ id: child.id, underPreArchived });
      }
    }
  }

  // Also check if any `rootId` itself sits under a pre-archived root we just found.
  for (const id of rootIds) {
    if (postReArchiveRestoreIds.includes(id)) continue;
    let cursor = byId.get(id);
    const seen = new Set<string>([id]);
    while (cursor) {
      const parentId = recruiterOf(cursor);
      if (!parentId || seen.has(parentId)) break;
      seen.add(parentId);
      if (preArchivedRootSet.has(parentId)) {
        postReArchiveRestoreIds.push(id);
        break;
      }
      cursor = byId.get(parentId);
    }
  }

  return { preArchivedRoots, postReArchiveRestoreIds };
}

export interface BatchArchiveResult {
  succeededAgentIds: string[];
  failedAgentIds: string[];
  succeededWorkIds: string[];
  failedWorkIds: string[];
  preArchivedRoots: string[];
  postReArchiveRestoreIds: string[];
}

export async function runBatchArchive(
  allAgentsSnapshot: readonly Agent[],
  targetAgentIds: readonly string[],
  targetWorkIds: readonly string[],
  archiveAgent: (id: string, archived: boolean) => Promise<unknown>,
  archiveWork: (id: string, archived: boolean) => Promise<unknown>,
): Promise<BatchArchiveResult> {
  const [agentResults, workResults] = await Promise.all([
    Promise.allSettled(targetAgentIds.map((id) => archiveAgent(id, true))),
    Promise.allSettled(targetWorkIds.map((id) => archiveWork(id, true))),
  ]);

  const succeededAgentIds: string[] = [];
  const failedAgentIds: string[] = [];
  agentResults.forEach((res, i) => {
    if (res.status === "fulfilled") succeededAgentIds.push(targetAgentIds[i]);
    else failedAgentIds.push(targetAgentIds[i]);
  });

  const succeededWorkIds: string[] = [];
  const failedWorkIds: string[] = [];
  workResults.forEach((res, i) => {
    if (res.status === "fulfilled") succeededWorkIds.push(targetWorkIds[i]);
    else failedWorkIds.push(targetWorkIds[i]);
  });

  const { preArchivedRoots, postReArchiveRestoreIds } = preArchivedRecruitRoots(
    allAgentsSnapshot,
    succeededAgentIds,
  );

  return {
    succeededAgentIds,
    failedAgentIds,
    succeededWorkIds,
    failedWorkIds,
    preArchivedRoots,
    postReArchiveRestoreIds,
  };
}

export async function undoBatchArchive(
  result: BatchArchiveResult,
  archiveAgent: (id: string, archived: boolean) => Promise<unknown>,
  archiveWork: (id: string, archived: boolean) => Promise<unknown>,
): Promise<{ failedCount: number }> {
  let failedCount = 0;
  const countFailed = (settled: PromiseSettledResult<unknown>[]) => {
    for (const r of settled) if (r.status === "rejected") failedCount++;
  };

  // 1. Restore only the agents & works that actually succeeded in the batch archive.
  const [restoredAgents, restoredWorks] = await Promise.all([
    Promise.allSettled(result.succeededAgentIds.map((id) => archiveAgent(id, false))),
    Promise.allSettled(result.succeededWorkIds.map((id) => archiveWork(id, false))),
  ]);
  countFailed(restoredAgents);
  countFailed(restoredWorks);

  // 2. Re-archive recruits that were already archived prior to the batch archive,
  //    undoing Hub's recursive unarchive cascade on them.
  if (result.preArchivedRoots.length > 0) {
    const reArchived = await Promise.allSettled(
      result.preArchivedRoots.map((id) => archiveAgent(id, true)),
    );
    countFailed(reArchived);
  }

  // 3. Edge case: if an unarchived target sat beneath a pre-archived parent, restore it last.
  if (result.postReArchiveRestoreIds.length > 0) {
    const restored = await Promise.allSettled(
      result.postReArchiveRestoreIds.map((id) => archiveAgent(id, false)),
    );
    countFailed(restored);
  }

  return { failedCount };
}
