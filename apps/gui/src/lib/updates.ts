import { useEffect, useState, useSyncExternalStore } from "react";
import type { UpdateState } from "../bridge";

/**
 * Where the GUI's own update stands, kept current (src-tauri/src/updates.rs). `null` where nothing
 * updates (a development build, the page in a browser); `undefined` until the first answer.
 */
export function useUpdateState(): [UpdateState | null | undefined, (state: UpdateState | null) => void] {
  const bridge = window.crossagents?.updates;
  const [state, setState] = useState<UpdateState | null>();
  useEffect(() => {
    if (!bridge) return setState(null);
    let current = true;
    void bridge.get().then(state => { if (current) setState(state); }, () => { if (current) setState(null); });
    const unsubscribe = bridge.onState(state => { current = false; setState(state); });
    return () => { current = false; unsubscribe(); };
  }, [bridge]);
  return [state, setState];
}

const subscribeNone = () => () => {};
const noUpdate = () => undefined;
export function useUiUpdate() {
  const ui = window.crossagents?.updates?.ui;
  const update = useSyncExternalStore(ui?.subscribe ?? subscribeNone, ui?.get ?? noUpdate);
  return update && ui ? { ...update, apply: () => void ui.apply(update.id) } : undefined;
}

export function requestRestart() {
  window.dispatchEvent(new Event("crossagents:restart"));
}
