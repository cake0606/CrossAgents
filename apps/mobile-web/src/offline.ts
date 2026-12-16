// One database per pairing. Only UI preferences and the pairing itself need synchronous storage.
let db: IDBDatabase | undefined;
let currentDevice: string | undefined;
let generation = 0;
const memory = new Map<string, unknown>();
const listeners = new Set<() => void>();
let revision = 0;
let pending = 0;
const unsaved = new Set<string>();
export const unsafeToReload = () => pending > 0 || unsaved.size > 0;
export const offlineReady = () => Boolean(db);
export const offlineDevice = () => currentDevice;
export const busy = () => pending > 0;
export const version = () => revision;
export function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
export function notify() {
  revision++;
  listeners.forEach(cb => cb());
}

export async function initOffline(device?: string) {
  const epoch = ++generation;
  db?.close();
  db = undefined;
  currentDevice = device;
  memory.clear();
  unsaved.clear();
  if (!device) return;
  try {
    const opened = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("crossagents-mobile-" + device, 1);
      req.onupgradeneeded = () => req.result.createObjectStore("records");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (epoch !== generation) { opened.close(); return; }
    db = opened;
    opened.onversionchange = () => opened.close();
    await new Promise<void>((resolve, reject) => {
      const tx = opened.transaction("records");
      const req = tx.objectStore("records").openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor && epoch === generation) {
          memory.set(String(cursor.key), cursor.value);
          cursor.continue();
        }
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } catch {
    // Private mode / storage unavailable. Never acknowledge an unsaved offline send.
    if (epoch === generation) { db?.close(); db = undefined; memory.clear(); }
  }
}

/**
 * Re-reads all keys from the shared IndexedDB into memory so multi-tab writes (e.g. a draft
 * saved in another tab after this tab booted) are visible before deciding whether the pairing
 * database is safe to delete on revocation. Returns `false` if the DB is unavailable or failed.
 */
export async function refreshOfflineFromDb(): Promise<boolean> {
  const activeDb = db;
  if (!activeDb) return false;
  const epoch = generation;
  try {
    const fresh = new Map<string, unknown>();
    await new Promise<void>((resolve, reject) => {
      const tx = activeDb.transaction("records", "readonly");
      const req = tx.objectStore("records").openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          fresh.set(String(cursor.key), cursor.value);
          cursor.continue();
        }
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    if (epoch !== generation) return false;
    // Preserve any in-memory unsaved drafts/files that failed to persist to IndexedDB.
    for (const key of unsaved) {
      if (memory.has(key) && !fresh.has(key)) {
        fresh.set(key, memory.get(key));
      }
    }
    memory.clear();
    for (const [k, v] of fresh) memory.set(k, v);
    notify();
    return true;
  } catch {
    return false;
  }
}

export function forgetOffline(device?: string) {
  void initOffline();
  if (device && typeof indexedDB !== "undefined") indexedDB.deleteDatabase("crossagents-mobile-" + device);
  notify();
}
export const read = <T>(key: string) => memory.get(key) as T | undefined;
export const keys = (prefix: string) => Array.from(memory.keys()).filter(k => k.startsWith(prefix));

export interface UnsentSessionRef {
  id: string;
  label?: string;
  mode?: string;
}

export interface UnsentDraftItem {
  key: string;
  agentId: string;
  text: string;
  refs: UnsentSessionRef[];
}

export interface UnsentFileItem {
  key: string;
  agentId: string;
  upload: { name: string; mime: string; blob: Blob };
}

export interface UnsentOutboxItem {
  key: string;
  agent: string;
  created: number;
  state: "waiting" | "sending" | "failed";
  error?: string;
  text: string;
  sessionRefs: UnsentSessionRef[];
  attachments: Array<{ name: string; mime: string; blob: Blob }>;
}

export interface UnsentLocalItems {
  outbox: UnsentOutboxItem[];
  drafts: UnsentDraftItem[];
  files: UnsentFileItem[];
}

function normalizeSessionRefs(
  raw: unknown,
): UnsentSessionRef[] {
  if (!Array.isArray(raw)) return [];
  const out: UnsentSessionRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as {
      agent?: string;
      agentId?: string;
      agent_id?: string;
      name?: string;
      mode?: string;
    };
    const id = r.agentId ?? r.agent ?? r.agent_id ?? "";
    if (!id) continue;
    out.push({
      id,
      ...(r.name ? { label: r.name } : {}),
      ...(r.mode ? { mode: r.mode } : {}),
    });
  }
  return out;
}

/**
 * Single source of truth for all local-only user inputs (`send:*`, `draft:*`, `files:*`),
 * including refs-only drafts and outbox `session_refs`, driving revocation retention, display,
 * export, and clear confirmation consistently.
 */
export function collectUnsentLocalItems(): UnsentLocalItems {
  const outbox: UnsentOutboxItem[] = keys("send:")
    .map((k): UnsentOutboxItem | null => {
      const e = read<{
        agent: string;
        created?: number;
        state: "waiting" | "sending" | "failed";
        error?: string;
        body: {
          text?: string;
          session_refs?: unknown;
          attachments?: Array<{ name: string; mime: string; blob: Blob }>;
        };
      }>(k);
      if (!e?.body) return null;
      return {
        key: k,
        agent: e.agent,
        created: e.created ?? 0,
        state: e.state,
        ...(e.error !== undefined ? { error: e.error } : {}),
        text: e.body.text ?? "",
        sessionRefs: normalizeSessionRefs(e.body.session_refs),
        attachments: Array.isArray(e.body.attachments) ? e.body.attachments : [],
      };
    })
    .filter((x): x is UnsentOutboxItem => x !== null)
    .sort((a, b) => a.created - b.created);

  const drafts: UnsentDraftItem[] = keys("draft:")
    .map((k): UnsentDraftItem | null => {
      const v = read<{ text?: string; refs?: unknown }>(k);
      const text = v?.text ?? "";
      const refs = normalizeSessionRefs(v?.refs);
      if (!text.trim() && refs.length === 0) return null;
      return { key: k, agentId: k.slice("draft:".length), text, refs };
    })
    .filter((x): x is UnsentDraftItem => x !== null);

  const files: UnsentFileItem[] = keys("files:").flatMap((k) => {
    const list = read<Array<{ id?: string; upload: { name: string; mime: string; blob: Blob } }>>(k) ?? [];
    return list
      .filter((item) => Boolean(item?.upload?.blob))
      .map((item, idx) => ({
        key: `${k}:${item.id ?? idx}`,
        agentId: k.slice("files:".length),
        upload: item.upload,
      }));
  });

  return { outbox, drafts, files };
}

export function formatUnsentTextExport(
  text: string,
  refs: ReadonlyArray<UnsentSessionRef>,
): string {
  const parts: string[] = [];
  if (refs.length > 0) {
    parts.push(
      refs
        .map((r) => `[引用会话] ${r.label || r.id}${r.mode ? ` (${r.mode})` : ""}`)
        .join("\n"),
    );
  }
  if (text.trim()) parts.push(text);
  return parts.join("\n\n");
}

/** True when any local-only user input (draft text/refs, staged attachments, or outbox) is stored. */
export const hasUnsentLocalData = () => {
  const { outbox, drafts, files } = collectUnsentLocalItems();
  return outbox.length > 0 || drafts.length > 0 || files.length > 0;
};

/**
 * Deletes remote server caches (`snapshot`, `avatars`, `recent`, `chat:*`) while preserving
 * local-only user inputs (`draft:*`, `files:*`, `send:*`). Used on device revocation so
 * server data is wiped immediately without destroying unsent local drafts before export.
 */
export async function purgeRemoteCaches() {
  const changes: Record<string, undefined> = {
    snapshot: undefined,
    avatars: undefined,
    recent: undefined,
  };
  for (const key of keys("chat:")) changes[key] = undefined;
  await write(changes);
  notify();
}

// Cache writes are visible synchronously when switching screens. Durable actions (enqueue,
// claim and acknowledge) become visible only after the entire transaction commits.
export async function write(changes: Record<string, unknown>, durable = false,
    guard?: {key:string; state:string}) {
  const epoch = generation;
  const ok = await commit(changes, durable, guard);
  if (epoch === generation) for (const key of Object.keys(changes)) {
    if (!key.startsWith("draft:") && !key.startsWith("files:")) continue;
    if (ok) unsaved.delete(key);
    else if (memory.has(key)) unsaved.add(key);
  }
  return ok;
}

async function commit(changes: Record<string, unknown>, durable: boolean, guard?: {key:string; state:string}) {
  const epoch = generation;
  function apply() {
    for (const [key, value] of Object.entries(changes)) {
      if (value === undefined) memory.delete(key);
      else memory.set(key, value);
    }
  }
  if (!durable) apply();
  if (!db) return false;
  pending++;
  try {
    const tx = db.transaction("records", "readwrite");
    const store = tx.objectStore("records");
    return await new Promise<boolean>(resolve => {
      let conflict = false;
      tx.onabort = () => resolve(false);
      tx.oncomplete = () => {
        if (epoch !== generation || conflict) return resolve(false);
        if (durable) apply();
        resolve(true);
      };
      function save() {
        try {
          for (const [key, value] of Object.entries(changes)) {
            if (value === undefined) store.delete(key);
            else store.put(value, key);
          }
        } catch { tx.abort(); }
      }
      // A second tab may have claimed or removed the record since this page loaded.
      if (!guard) return save();
      const check = store.get(guard.key);
      check.onsuccess = () => {
        if (check.result?.state === guard.state) return save();
        conflict = true;
        if (epoch !== generation) return;
        if (check.result) memory.set(guard.key, check.result);
        else memory.delete(guard.key);
        notify();
      };
    });
  } catch { return false; }
  finally { pending--; }
}
