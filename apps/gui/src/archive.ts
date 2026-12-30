import { useSyncExternalStore } from "react";
import type { Work } from "@bindings/Work";
import { api } from "./api";
import { onConnectionStatus, onHubEvent } from "./hub";
import { ArchiveList } from "./lib/archiveList";
import { recruiterOf } from "./lib/projectArchive";

// The sidebar, focus bar, palette and open conversations used to each fetch
// the entire roster after the same burst of agent events.
const agents = new ArchiveList(() => api.listAgents().then(r => r.agents), recruiterOf);
const works = new ArchiveList(async () => {
  const { works } = await api.listWorks();
  return works.slice().sort((a, b) => b.updated_at.localeCompare(a.updated_at));
});

onConnectionStatus(status => {
  agents.setConnected(status === "connected");
  works.setConnected(status === "connected");
});
onHubEvent(({ type }) => {
  if (type === "agent.created" || type === "agent.updated" || type === "agent.removed" || type === "agent.status_changed") {
    agents.invalidate();
  }
  if (type.startsWith("work.") || type.startsWith("run.")) works.invalidate();
});

export function useAgents() {
  return { ...useSyncExternalStore(agents.subscribe, agents.snapshot), reload: agents.reload };
}

// A hub without work support (or permission) must not receive a works request.
const empty = { data: [] as Work[], loading: false, pending: new Set<string>() };
const disabled = (): ReturnType<typeof works.snapshot> => empty;
const noop = () => () => {};
export function useWorks(enabled: boolean) {
  return useSyncExternalStore(enabled ? works.subscribe : noop, enabled ? works.snapshot : disabled);
}

export function archiveAgent(id: string, archived: boolean, options?: { onlyIfIdle?: boolean }) {
  return agents.change(id, archived, () => api.archiveAgent(id, archived, options));
}
export function archiveWork(id: string, archived: boolean) {
  return works.change(id, archived, () => api.archiveWork(id, archived));
}
