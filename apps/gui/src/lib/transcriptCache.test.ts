import assert from "node:assert/strict";
import { test } from "node:test";
import type { Event as HubEvent } from "@bindings/Event";
import type { Transcript } from "@bindings/Transcript";
import { TranscriptCache } from "./transcriptCache.ts";

const tick = () => new Promise((done) => setImmediate(done));
const noop = () => {};
const history = (id: string, last_seq = 1): Transcript =>
  ({ agent: { id }, turns: [], last_seq, switches: [] } as unknown as Transcript);
const output = (id: string, seq: number): HubEvent =>
  ({ type: "agent.output", seq, data: { id, text: String(seq), stream: "text" } } as HubEvent);

// Append rather than replace so duplicate event application is visible.
function fold(t: Transcript, e: HubEvent): Transcript {
  if (e.type !== "agent.output" || t.agent.id !== e.data.id) return t;
  return { ...t, error: (t.error ?? "") + e.data.text, last_seq: e.seq };
}

function setup() {
  const reads: { key: string; resolve: (t: Transcript) => void; reject: (e: Error) => void }[] = [];
  const cache = new TranscriptCache((key) => new Promise((resolve, reject) => reads.push({ key, resolve, reject })), fold);
  cache.setConnected(true);
  return { cache, reads };
}

test("two panes and rapid A/B/A switches share reads and replay only post-snapshot events", async () => {
  const { cache, reads } = setup();
  const leave = cache.subscribe("a", noop);
  const closePane = cache.subscribe("a", () => {});
  leave();
  closePane();
  cache.subscribe("b", noop);
  cache.subscribe("a", noop);
  cache.event(output("a", 2));
  cache.event(output("b", 3));
  cache.event(output("a", 4));
  assert.deepEqual(reads.map((r) => r.key), ["a", "b"]);
  reads[1].resolve(history("b"));
  reads[0].resolve(history("a", 2));
  await tick();
  assert.equal(cache.snapshot("a").transcript?.error, "4");
  assert.equal(cache.snapshot("b").transcript?.error, "3");
});

test("returning immediately sees live changes, including events racing a background refresh", async () => {
  const { cache, reads } = setup();
  const leave = cache.subscribe("a", noop);
  reads[0].resolve(history("a"));
  await tick();
  leave();
  cache.event(output("a", 2));
  cache.subscribe("a", noop);
  assert.equal(cache.snapshot("a").transcript?.error, "2");
  assert.equal(reads.length, 1);
  const refreshed = cache.reload("a");
  cache.event(output("a", 3));
  assert.equal(cache.snapshot("a").transcript?.error, "23");
  reads[1].resolve({ ...history("a", 2), error: "fresh" });
  await refreshed;
  cache.event(output("a", 3));
  assert.equal(cache.snapshot("a").transcript?.error, "fresh3");
});

test("an older snapshot stays visible during one shared background read", async (t) => {
  const { cache, reads } = setup();
  const id = "00000000-0000-0000-0000-000000000001";
  const leave = cache.subscribe(id, noop);
  cache.event(output(id, 2));
  reads[0].resolve(history(id));
  await tick();
  leave();
  const later = Date.now() + 31_000;
  t.mock.method(Date, "now", () => later);
  cache.subscribe(id, noop);
  cache.subscribe(id, () => {});
  assert.equal(reads.length, 2);
  assert.equal(cache.snapshot(id).transcript?.error, "2");
  reads[1].resolve(history(id, 5));
  await tick();
  assert.equal(cache.snapshot(id).transcript?.last_seq, 5);
});

test("disconnect drops cached sessions and late responses even if the new hub has lower seq", async () => {
  const { cache, reads } = setup();
  const leave = cache.subscribe("b", noop);
  cache.subscribe("a", noop);
  reads[0].resolve(history("b"));
  reads[1].resolve(history("a", 99));
  await tick();
  leave();
  const stale = cache.reload("a");
  cache.setConnected(false);
  assert.equal(cache.snapshot("a").transcript, undefined);
  assert.equal(cache.snapshot("b").transcript, undefined);
  cache.setConnected(true);
  assert.deepEqual(reads.map((r) => r.key), ["b", "a", "a", "a"]);
  reads[3].resolve(history("a", 1));
  reads[2].resolve(history("a", 100));
  await stale;
  assert.equal(cache.snapshot("a").transcript?.last_seq, 1);
});

test("recent history is bounded, keeps visible panes and excludes removed or reassignable names", async () => {
  const cache = new TranscriptCache(async (key) => history(key === "Alice" ? "a" : key), fold);
  cache.setConnected(true);
  cache.subscribe("visible", noop);
  for (const key of ["Alice", "a", "b", "c", "d", "e"]) {
    const leave = cache.subscribe(key, noop);
    await tick();
    leave();
    if (key === "Alice") assert.equal(cache.snapshot(key).transcript, undefined);
  }
  assert.equal(cache.snapshot("visible").transcript?.agent.id, "visible");
  assert.equal(cache.snapshot("a").transcript, undefined);
  assert.equal(cache.snapshot("b").transcript?.agent.id, "b");
  cache.event({ type: "agent.removed", seq: 9, data: { id: "b", name: "Bob" } } as HubEvent);
  assert.equal(cache.snapshot("b").transcript, undefined);
});

test("a failed first read retries on return, and not-found clears a warm snapshot", async () => {
  const { cache, reads } = setup();
  const leave = cache.subscribe("a", noop);
  reads[0].reject(new Error("timeout"));
  await tick();
  assert.equal(cache.snapshot("a").error, "timeout");
  leave();
  cache.subscribe("a", noop);
  reads[1].resolve(history("a"));
  await tick();
  assert.equal(cache.snapshot("a").error, undefined);
  const refresh = cache.reload("a");
  reads[2].reject(Object.assign(new Error("not found"), { status: 404 }));
  await refresh;
  assert.deepEqual(cache.snapshot("a"), { transcript: undefined, error: "not found" });
});
