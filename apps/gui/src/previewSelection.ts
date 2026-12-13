import { useEffect, useRef, useSyncExternalStore } from "react";
import type { Transcript } from "@bindings/Transcript";
import { outputPath } from "./lib/preview";
import { openTool } from "./panes";

type Choice = { path: string; pinned: boolean };
const choices = new Map<string, Choice>();
const listeners = new Set<() => void>();

export function selectPreview(agent: string, path: string, pinned = false, open = true) {
  choices.set(agent, { path, pinned });
  for (const notify of listeners) notify();
  if (open) openTool("preview", { agent });
}

export function usePreviewChoice(agent: string) {
  return useSyncExternalStore((notify) => {
    listeners.add(notify);
    return () => listeners.delete(notify);
  }, () => choices.get(agent));
}

// Subscribe to the existing conversation, not a second transcript or a
// workspace scan. Replaying history must not open a drawer over the chat.
export function usePreviewFollow(transcript: Transcript | undefined, active: boolean) {
  const last = useRef<{ turn: string; path?: string; opened: boolean } | undefined>(undefined);
  const turn = active ? transcript?.turns.findLast(t => t.started_at) : undefined;
  const agent = transcript?.agent.id;
  useEffect(() => {
    if (!agent || !turn) return;
    const prev = last.current;
    const same = prev?.turn === turn.message_id;
    const update = () => {
      const path = outputPath(turn);
      const opened = same && prev.opened;
      last.current = { turn: turn.message_id, path, opened };
      if (!path || (same && prev.path === path) || choices.get(agent)?.pinned) return;
      if (!prev && choices.has(agent)) return;
      const open = !!prev && !opened && !document.hidden && localStorage.getItem("crossagents.autoPreview") !== "off";
      selectPreview(agent, path, false, open);
      last.current.opened = true;
    };
    if (!same || turn.completed_at) return update();
    // Never rescan a long turn for every streamed token.
    const timer = setTimeout(update, 180);
    return () => clearTimeout(timer);
  }, [turn, agent]);
}
