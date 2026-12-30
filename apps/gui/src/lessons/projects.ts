// "需要你" rows for projects whose identity waits on a person (docs/tasks/LESSONS.md §4.2,
// L3): a checkout whose directory now points at a remote the project does not know. Binding
// or merging happens on the 排障记录 page, so the row opens it.

import { useEffect } from "react";
import type { RunDetail } from "@bindings/RunDetail";
import { api } from "../api";
import { useHubData } from "../hub";
import type { TodoItem } from "../lib/todos";
import { wsKey } from "../lib/projectView";

// Binding and merging do not emit a hub event. Refresh on a successful decision.
export const PROJECTS_CHANGED = "crossagents:projects-changed";

/** One row per project whose identity is unconfirmed, attributed to the newest run there. */
export function useUnboundProjects(runs: readonly RunDetail[]): TodoItem[] {
  const projects = useHubData(
    () => api.projects(),
    [runs.length],
    (e) => e.type === "run.created" || e.type === "lesson.created" || e.type === "lesson.updated",
  );
  useEffect(() => {
    window.addEventListener(PROJECTS_CHANGED, projects.reload);
    return () => window.removeEventListener(PROJECTS_CHANGED, projects.reload);
  }, [projects.reload]);
  const out: TodoItem[] = [];
  for (const p of projects.data ?? []) {
    if (!p.unconfirmed_remote || !p.paths.length) continue;
    const checkouts = p.paths.map((at) => wsKey(at.path));
    const near = runs
      .filter((d) => checkouts.includes(wsKey(d.run.repo)))
      .sort((a, b) => b.run.updated_at.localeCompare(a.run.updated_at))[0];
    out.push({
      id: `project:${p.id}`,
      agent: near?.run.planner ?? "",
      project: p.name,
      kind: "notice",
      summary: `确认新的远程仓库：${p.unconfirmed_remote}`,
      action: "confirm",
      href: "#/lessons",
      since: near?.run.updated_at ?? "",
    });
  }
  return out;
}
