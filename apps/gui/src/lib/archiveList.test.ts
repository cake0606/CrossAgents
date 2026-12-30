import assert from "node:assert/strict";
import { test } from "node:test";
import { ArchiveList } from "./archiveList.ts";

type Entry = { id: string; parent?: string; archived_at?: string | null; topic?: string };
const active: Entry = { id: "lead", archived_at: null };
const archived: Entry = { ...active, archived_at: "2026-12-26T00:00:00Z" };
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

test("one read for all mounted lists; archive moves a recruit tree before the POST and rejection restores it", async t => {
  const rows: Entry[] = [
    { ...active, parent: "grand" }, { id: "child", parent: "lead" },
    { id: "grand", parent: "child" }, { id: "other" },
  ];
  let reads = 0;
  const list = new ArchiveList<Entry>(async () => { reads++; return rows; }, row => row.parent ?? null);
  list.setConnected(true);
  t.after(() => list.setConnected(false));
  for (let i = 0; i < 6; i++) list.subscribe(() => {});
  await turn();
  assert.equal(reads, 1);
  const write = deferred<Entry>();
  const archive = list.change("lead", true, () => write.promise);
  const moving = list.snapshot();
  assert.deepEqual(moving.data!.map(row => !!row.archived_at), [true, true, true, false]);
  assert.deepEqual([...moving.pending], ["lead", "child", "grand"]);
  assert.equal(rows[0].archived_at, null);
  await assert.rejects(list.change("lead", false, async () => active), /正在处理/);
  write.reject(new Error("still busy"));
  await assert.rejects(archive, /still busy/);
  assert.equal(list.snapshot().data, rows);
  assert.equal(list.snapshot().pending.size, 0);
});

test("a late roster cannot resurrect a confirmed archive; a failed undo keeps it archived", async t => {
  const late = deferred<Entry[]>();
  let reads = 0;
  const list = new ArchiveList<Entry>(async () => ++reads === 2 ? late.promise : [active]);
  list.subscribe(() => {});
  list.setConnected(true);
  t.after(() => list.setConnected(false));
  await turn();
  list.reload();
  await turn();
  await list.change("lead", true, async () => archived);
  late.resolve([{ ...active, topic: "renamed" }]);
  await turn();
  assert.equal(list.snapshot().data![0].archived_at, archived.archived_at);
  assert.equal(list.snapshot().data![0].topic, "renamed");
  const undo = deferred<Entry>();
  const restoring = list.change("lead", false, () => undo.promise);
  assert.ok(!list.snapshot().data![0].archived_at);
  undo.reject(new Error("cannot restore"));
  await assert.rejects(restoring, /cannot restore/);
  assert.ok(list.snapshot().data![0].archived_at);
  // A newer authoritative read now takes precedence.
  list.reload();
  await turn();
  assert.equal(list.snapshot().data![0], active);
});

test("partial failures roll back only their own rows; a batch invalidates the list once", async t => {
  let reads = 0;
  const list = new ArchiveList<Entry>(async () => {
    reads++;
    return [reads === 1 ? active : archived, { id: "other" }];
  });
  list.setConnected(true);
  list.subscribe(() => {});
  t.after(() => list.setConnected(false));
  await turn();
  const good = list.change("lead", true, async () => archived);
  const bad = list.change("other", true, async () => { throw new Error("refused"); });
  assert.ok(list.snapshot().data!.every(row => row.archived_at));
  await Promise.allSettled([good, bad]);
  assert.deepEqual(list.snapshot().data!.map(row => !!row.archived_at), [true, false]);
  for (let i = 0; i < 15; i++) list.invalidate();
  await new Promise(resolve => setTimeout(resolve, 185));
  assert.equal(reads, 2);
});

test("a previous hub's write cannot contaminate a new connection or unlock its pending row", async t => {
  const list = new ArchiveList<Entry>(async () => [active]);
  list.subscribe(() => {});
  list.setConnected(true);
  t.after(() => list.setConnected(false));
  await turn();
  const old = deferred<Entry>();
  const before = list.change("lead", true, () => old.promise);
  list.setConnected(false);
  assert.equal(list.snapshot().data, undefined);
  list.setConnected(true);
  await turn();
  assert.equal(list.snapshot().data![0], active);
  const current = deferred<Entry>();
  const after = list.change("lead", true, () => current.promise);
  old.resolve(archived);
  await before;
  assert.ok(list.snapshot().pending.has("lead"));
  current.reject(new Error("refused"));
  await assert.rejects(after, /refused/);
  assert.equal(list.snapshot().data![0], active);
});
