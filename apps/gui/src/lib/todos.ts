/**
 * Human-work derivation, independent of streamed activity. Run approval waiting
 * times are approximate: the backend does not record when a run entered that
 * state, so without an explicit pending_since we can only use run.created_at.
 * Tasks instead fall back to their latest persisted handoff, then created_at.
 */
import type { Agent } from "@bindings/Agent";
import type { AgentId } from "@bindings/AgentId";
import type { HumanItem } from "@bindings/HumanItem";
import type { Run } from "@bindings/Run";
import type { Task } from "@bindings/Task";
import { planWaitsForPerson } from "./policy.ts";
import { homeOf, isChat, wsName } from "./projectView.ts";
import { runState } from "./taskState.ts";

export type TodoKind = "question" | "notice" | "approval" | "acceptance" | "paused";
export type TodoItem = {
  /** The source's persistent HumanItem.id, RunId or TaskId. */
  id: string;
  agent: AgentId;
  kind: TodoKind;
  /** The work's repository takes precedence over a member's own home/worktree. */
  project?: string;
  context?: string;
  summary: string;
  action: "answer" | "view" | "confirm";
  href: string | undefined;
  /** Explanation to display when the processing destination is unavailable. */
  reason?: string;
  since: string;
};

/**
 * Supply the persisted state-transition time when available. Current bindings have no
 * dedicated field for it; old records use the stable fallbacks above, never updated_at
 * (progress, policy edits and other activity can change that without a new wait).
 */
type Waiting = { pending_since?: string | null };
export type TodoRun = { run: Run & Waiting; tasks: readonly (Task & Waiting)[] };
export type TodoInput = { items: readonly HumanItem[]; runs: readonly TodoRun[]; now: number };

const path = (...parts: string[]) => "#/" + parts.map(encodeURIComponent).join("/");

export function todoProject(item: TodoItem, agent?: Agent): string {
  if (item.project) return item.project;
  if (!agent || !homeOf(agent)) return "未知项目";
  return isChat(agent) ? "独立会话" : wsName(homeOf(agent));
}

/** Keep older live work even when it has fallen out of the recent history window. */
export function sidebarRuns(runs: readonly Run[], recent = 12): Run[] {
  return [...runs].sort((a, b) => b.created_at.localeCompare(a.created_at))
    .filter((run, index) => index < recent || runState(run.status).bucket !== "ended");
}

/**
 * Human items can outlive their run or task. The hub owns timeouts: an old question
 * that is still open on a live task is not stale just because it has been waiting.
 * Informational notices are still readable in the conversation, not work to do.
 */
export function openRequests(items: readonly HumanItem[], runs: readonly TodoRun[]): HumanItem[] {
  const byRun = new Map(runs.map((detail) => [detail.run.id, detail]));
  return items.filter((item) => {
    if (item.status !== "open" || item.kind === "notice") return false;
    if (!item.run_id) return true;
    const detail = byRun.get(item.run_id);
    if (!detail || runState(detail.run.status).bucket === "ended") return false;
    if (item.action === "budget" && detail.run.status !== "paused") return false;
    if (!item.task_id) return true;
    const task = detail.tasks.find((t) => t.id === item.task_id);
    return !!task && !["merged", "cancelled", "failed"].includes(task.status);
  });
}

/**
 * A pure snapshot of server-confirmed human work. Viewing, unread marks, archived
 * agents and sidebar filters are deliberately not inputs. Pass the complete run list.
 * Question routes carry the HumanItem ID for the consumer to focus its question card.
 */
export function todoItems({ items, runs, now }: TodoInput): TodoItem[] {
  const out = new Map<string, TodoItem>();
  const byRun = new Map(runs.map(({ run }) => [run.id, run]));
  const requests = openRequests(items, runs);
  const add = (source: string, item: TodoItem) => {
    if (!out.has(source)) out.set(source, item);
  };
  for (const item of requests) {
    const approval = item.action === "approval";
    const run = item.run_id ? byRun.get(item.run_id) : undefined;
    const href = approval && item.run_id
      ? item.task_id ? path("runs", item.run_id, "tasks", item.task_id) : path("runs", item.run_id)
      : path("s", item.from, "questions", item.id);
    add(`human:${item.id}`, {
      id: item.id, agent: item.from,
      kind: approval ? "approval" : "question",
      project: run?.repo ? wsName(run.repo) : undefined, context: run?.title,
      summary: item.text, action: approval ? "confirm" : "answer",
      href, since: item.created_at,
    });
  }
  for (const { run, tasks } of runs) {
    // An actual open HumanItem remains actionable under any policy (e.g. a tool
    // approval). Only synthetic plan approvals are gated by the plan policy.
    if (runState(run.status).bucket === "ended") continue;
    const project = run.repo ? wsName(run.repo) : undefined;
    const hasApproval = requests.some((item) => item.action === "approval" && item.run_id === run.id && !item.task_id);
    if (run.status === "awaiting_approval" && planWaitsForPerson(run) && !hasApproval) {
      add(`run:${run.id}`, { id: run.id, agent: run.planner, kind: "approval", project, summary: run.title,
        action: "confirm", href: path("runs", run.id), since: run.pending_since ?? run.created_at });
    }
    // A pause normally comes with its own budget question. Show the decision once.
    if (run.status === "paused" && !requests.some((item) => item.run_id === run.id && item.action === "budget")) {
      add(`run:${run.id}`, { id: run.id, agent: run.planner, kind: "paused", project, summary: run.title, context: run.note ?? undefined,
        action: "view", href: path("runs", run.id), since: run.pending_since ?? run.created_at });
    }
    if (run.status !== "running") continue;
    for (const task of tasks) {
      if (task.status !== "passed") continue;
      add(`task:${task.id}`, { id: task.id, agent: task.assignee ?? task.issuer ?? run.planner, kind: "acceptance", project, context: run.title,
        summary: task.title, action: "confirm", href: path("runs", run.id, "tasks", task.id),
        since: task.pending_since ?? task.handoffs?.at(-1)?.at ?? task.created_at });
    }
  }
  // Invalid legacy timestamps sort last; now is only a deterministic fallback,
  // never a timeout that silently removes an open item.
  const time = (item: TodoItem) => Number.isFinite(Date.parse(item.since)) ? Date.parse(item.since) : now;
  return [...out.values()].sort((a, b) => time(a) - time(b));
}

/** remaining is the N in the consumer's “还有 N 项” expansion control. */
export function visibleTodos<T>(items: readonly T[], { cap = 3, expanded = false }: { cap?: number; expanded?: boolean } = {}): { items: T[]; remaining: number } {
  const limit = Number.isFinite(cap) ? Math.max(0, Math.floor(cap)) : 3;
  const shown = expanded ? [...items] : items.slice(0, limit);
  return { items: shown, remaining: items.length - shown.length };
}

/** Counts work items, including multiple items from the same agent. */
export function todoCount(items: readonly TodoItem[]): number {
  return items.length;
}
