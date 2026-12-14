import type { Event as HubEvent } from "@bindings/Event";
import type { Transcript } from "@bindings/Transcript";

type Snapshot = { transcript?: Transcript; error?: string };
type Entry = {
  state: Snapshot;
  listeners: Set<() => void>;
  readAt: number;
  pending?: HubEvent[];
  refreshAgain?: boolean;
};

const empty: Snapshot = {};
const maxRecent = 4;
const refreshAfter = 30_000;
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function publish(entry: Entry, state: Snapshot) {
  entry.state = state;
  entry.listeners.forEach((notify) => notify());
}

/** One snapshot and one read per open session, plus a small in-memory back stack. */
export class TranscriptCache {
  private entries = new Map<string, Entry>();
  private connected = false;
  private load: (key: string) => Promise<Transcript>;
  private fold: (t: Transcript, e: HubEvent) => Transcript;

  constructor(load: (key: string) => Promise<Transcript>, fold: (t: Transcript, e: HubEvent) => Transcript) {
    this.load = load;
    this.fold = fold;
  }

  snapshot(key: string): Snapshot {
    return this.entries.get(key)?.state ?? empty;
  }

  subscribe(key: string, notify: () => void) {
    const entry: Entry = this.entries.get(key) ?? { state: empty, listeners: new Set(), readAt: 0 };
    this.entries.set(key, entry);
    entry.listeners.add(notify);
    if (!entry.pending && (!entry.state.transcript || entry.state.error || Date.now() - entry.readAt >= refreshAfter)) {
      void this.reload(key);
    }
    return () => {
      entry.listeners.delete(notify);
      if (entry.listeners.size) return;
      // Names can be reassigned. Only stable IDs belong in the back stack.
      this.entries.delete(key);
      if (!this.connected || (entry.state.transcript && entry.state.transcript.agent.id !== key)) return;
      this.entries.set(key, entry);
      const recent = [...this.entries].filter(([, e]) => !e.listeners.size);
      for (const [old] of recent.slice(0, -maxRecent)) this.entries.delete(old);
    };
  }

  setConnected(connected: boolean) {
    if (connected === this.connected) return;
    this.connected = connected;
    for (const [key, entry] of this.entries) {
      if (connected) {
        void this.reload(key);
      } else if (!entry.listeners.size) {
        this.entries.delete(key);
      } else {
        // A restarted/different hub may start at a lower sequence.
        entry.pending = undefined;
        entry.refreshAgain = false;
        publish(entry, empty);
      }
    }
  }

  async reload(key: string) {
    const entry = this.entries.get(key);
    if (!entry || !this.connected) return;
    if (entry.pending) {
      entry.refreshAgain = true;
      return;
    }
    // The buffer also identifies this particular request across reconnects and eviction.
    const pending: HubEvent[] = [];
    entry.pending = pending;
    const current = () => this.entries.get(key) === entry && entry.pending === pending;
    try {
      let t = await this.load(key);
      if (!current()) return;
      if (!entry.listeners.size && key !== t.agent.id) {
        this.entries.delete(key);
        return;
      }
      for (const event of pending) {
        if (event.seq > t.last_seq) t = this.fold(t, event);
      }
      if (t.last_seq >= (entry.state.transcript?.last_seq ?? 0)) {
        entry.readAt = Date.now();
        publish(entry, { transcript: t });
      }
    } catch (err) {
      if (!current()) return;
      const status = (err as { status?: number } | null)?.status;
      const transcript = status === 401 || status === 403 || status === 404 ? undefined : entry.state.transcript;
      publish(entry, { transcript, error: err instanceof Error ? err.message : String(err) });
    } finally {
      if (current()) {
        entry.pending = undefined;
        if (entry.refreshAgain) {
          entry.refreshAgain = false;
          void this.reload(key);
        }
      }
    }
  }

  event(event: HubEvent) {
    if (!this.connected || !event.type.startsWith("agent.")) return;
    if (!("data" in event) || !event.data || typeof event.data !== "object") return;
    const id = event.type === "agent.updated" || event.type === "agent.created"
      ? event.data.agent.id
      : "id" in event.data ? event.data.id : undefined;
    for (const [key, entry] of this.entries) {
      const t = entry.state.transcript;
      if (t && (id !== t.agent.id || event.seq <= t.last_seq)) continue;
      if (event.type === "agent.removed" && (t || event.data.id === key || event.data.name === key)) {
        entry.pending = undefined;
        entry.refreshAgain = false;
        if (entry.listeners.size) publish(entry, { error: "Agent not found" });
        else this.entries.delete(key);
        continue;
      }
      if (!t) {
        // UUID routes can skip unrelated output even before the first read finishes.
        // For a name the response supplies the ID used by the fold.
        if (!uuid.test(key) || id === key.toLowerCase()) entry.pending?.push(event);
        continue;
      }
      const next = this.fold(t, event);
      if (next !== t) {
        entry.pending?.push(event);
        publish(entry, { transcript: next });
      }
    }
  }
}
