import { test } from "node:test";
import assert from "node:assert/strict";
import { IDLE_MS, maySwap, tabsSaved, startUiUpdates } from "./quietUpdate.ts";
test("quiet update waits for inactivity, blur and no terminal or active work", () => {
  assert.equal(maySwap(IDLE_MS - 1, false, false), false);
  assert.equal(maySwap(IDLE_MS, true, false), false);
  assert.equal(maySwap(IDLE_MS, false, true), false);
  assert.equal(maySwap(IDLE_MS, false, false), true);
});

test("hidden native tabs require a restorable layout, independent of dock order", () => {
  const tabs = { "web:a": {id: 6, index: 1, length: 2}, "web:b": {id: 2, index: 0, length: 1} };
  const layout = { right: {tabs: ["web:b"]}, bottom: {tabs: ["web:a"]}, web: {"web:b": "about:blank", "web:a": "https://example.com"} };
  assert.equal(tabsSaved({}, null), true);
  assert.equal(tabsSaved(tabs, JSON.stringify(layout)), true);
  assert.equal(tabsSaved(tabs, null), false);
  assert.equal(tabsSaved(tabs, "{"), false);
  assert.equal(tabsSaved(tabs, JSON.stringify({...layout, web: {}})), false);
  assert.equal(tabsSaved(tabs, JSON.stringify({...layout, bottom: {tabs: []}})), false);
});

test("a pending update waits for the visible web pane and retries if a browser request races the swap", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const timers: (() => Promise<void>)[] = [];
  let visible = true;
  let busy = false;
  let reloads = 0;
  let snapshot = "";
  const globals = {
    __BUILD__: { dev: false },
    window: { addEventListener() {} },
    document: {
      hasFocus: () => false,
      querySelector: (s: string) => visible && s.includes(".web-pane") ? {} : null,
      querySelectorAll: () => [],
    },
    sessionStorage: {
      setItem(_: string, data: string) { snapshot = data; },
      removeItem() { snapshot = ""; },
    },
    location: { hash: "#/session/a", reload() { reloads++; } },
    setTimeout: (fn: () => Promise<void>) => timers.push(fn),
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const calls: string[] = [];
  const tabs = { "web:a": { id: 4, index: 0, length: 1 } };
  startUiUpdates(async <T>(command: string) => {
    calls.push(command);
    if (command === "ui_check") return 12 as T;
    if (command === "ui_apply" && calls.length === 2) busy = true;
    return "" as T;
  }, () => busy, () => tabs);
  now = IDLE_MS;
  await timers.shift()!();
  assert.deepEqual(calls, ["ui_check"]);
  visible = false;
  await timers.shift()!();
  assert.deepEqual(calls, ["ui_check", "ui_apply", "ui_cancel"]);
  assert.equal(snapshot, "");
  assert.equal(reloads, 0);
  busy = false;
  await timers.shift()!();
  assert.equal(reloads, 1);
  assert.deepEqual(JSON.parse(snapshot).tabs, tabs);
});
