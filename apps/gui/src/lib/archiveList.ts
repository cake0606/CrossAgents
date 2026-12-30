import { ResourceCache } from "./resourceCache.ts";

type Row = { id: string; archived_at?: string | null };
type Change = { id: string; at: string | null; pending: boolean };
type Snapshot<T> = { data?: T[]; loading: boolean; error?: string; pending: ReadonlySet<string> };

/** Project just the requested visibility, never a fake process status. A lead's
 * recruits move with it. Walk newest-first so an undo wins, even in a cycle. */
function project<T extends Row>(rows: T[], changes: Set<Change>, parent?: (row: T) => string | null) {
  const children = new Map<string, string[]>();
  if (parent) for (const row of rows) {
    const id = parent(row);
    if (!id) continue;
    if (!children.has(id)) children.set(id, []);
    children.get(id)!.push(row.id);
  }
  const byId = new Map<string, Change>();
  const pending = new Set<string>();
  for (const change of [...changes].reverse()) {
    const stack = [change.id];
    while (stack.length) {
      const id = stack.pop()!;
      if (byId.has(id)) continue;
      byId.set(id, change);
      if (change.pending) pending.add(id);
      for (const child of children.get(id) ?? []) stack.push(child);
    }
  }
  const data = rows.map(row => {
    const change = byId.get(row.id);
    if (!change || !!row.archived_at === !!change.at) return row;
    // Agent uses null for an active session; Work omits the field.
    return { ...row, archived_at: change.at ?? (parent ? null : undefined) };
  });
  return { data, pending };
}

/** One shared list per hub. A GET started before a POST completed cannot
 * overwrite its result. Failed writes reveal the latest real rows immediately. */
export class ArchiveList<T extends Row> {
  private source: ResourceCache<T[]>;
  private parent?: (row: T) => string | null;
  private changes = new Set<Change>();
  private writing = new Set<string>();
  private listeners = new Set<() => void>();
  private view?: Snapshot<T>;
  private connected = false;
  private timer?: ReturnType<typeof setTimeout>;
  private scheduled = false;

  constructor(load: () => Promise<T[]>, parent?: (row: T) => string | null) {
    this.parent = parent;
    this.source = new ResourceCache(async () => {
      const settled = [...this.changes].filter(c => !c.pending);
      const rows = await load();
      for (const change of settled) this.changes.delete(change);
      return rows;
    });
    this.source.subscribe(() => this.publish());
  }

  snapshot = (): Snapshot<T> => {
    if (!this.view) {
      const state = this.source.snapshot();
      this.view = state.data && this.changes.size
        ? { ...state, ...project(state.data, this.changes, this.parent) }
        : { ...state, pending: new Set() };
    }
    return this.view;
  };

  private publish() {
    this.view = undefined;
    // A project archive can enqueue hundreds of operations in one click.
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.listeners.forEach(notify => notify());
    });
  }

  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    if (this.connected) this.source.ensure();
    return () => { this.listeners.delete(notify); };
  };

  setConnected(connected: boolean) {
    this.connected = connected;
    if (!connected) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.changes.clear();
      this.writing.clear();
      this.source.reset();
    } else if (this.listeners.size) this.source.ensure();
  }

  reload = () => {
    if (this.connected) void this.source.refresh();
  };

  invalidate() {
    if (!this.connected || this.timer !== undefined) return;
    if (!this.listeners.size) {
      this.source.reset();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.listeners.size) this.reload();
      else this.source.reset();
    }, 150);
  }

  async change<R extends Row>(id: string, archived: boolean, write: () => Promise<R>) {
    if (this.writing.has(id)) throw new Error("正在处理，请稍后重试");
    this.writing.add(id);
    const change = { id, at: archived ? new Date().toISOString() : null, pending: true };
    this.changes.add(change);
    this.publish();
    try {
      const row = await write();
      change.at = row.archived_at ?? null;
      change.pending = false;
      return row;
    } finally {
      if (this.changes.has(change)) {
        this.writing.delete(id);
        if (change.pending) this.changes.delete(change);
        this.publish();
        // Also reconcile a lost response: the hub may already have committed.
        this.invalidate();
      }
    }
  }
}
