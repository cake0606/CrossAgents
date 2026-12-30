import { test, type TestContext } from "node:test";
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

function mockPage(t: TestContext) {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const timers: (() => Promise<void>)[] = [];
  class TextArea { value = ""; }
  const page = { visible: true, focused: false, input: new TextArea(), reloads: 0, snapshot: "" };
  const globals = {
    __BUILD__: { dev: false },
    HTMLTextAreaElement: TextArea,
    window: { addEventListener() {} },
    document: {
      hasFocus: () => page.focused,
      querySelector: (s: string) => page.visible && s.includes(".web-pane") ? {} : null,
      querySelectorAll: (s: string) => s.includes("textarea") ? [page.input] : [],
    },
    sessionStorage: {
      setItem(_: string, data: string) { page.snapshot = data; },
      removeItem() { page.snapshot = ""; },
    },
    location: { hash: "#/s/a", reload() { page.reloads++; } },
    setTimeout: (fn: () => Promise<void>) => timers.push(fn),
    clearTimeout: () => { timers.length = 0; },
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  return { page, tick: (ms: number) => { now += ms; return timers.shift()!(); } };
}

test("a pending update waits for the visible web pane and retries if a browser request races the swap", async (t) => {
  const { page, tick } = mockPage(t);
  let busy = false;
  const calls: string[] = [];
  const tabs = { "web:a": { id: 4, index: 0, length: 1 } };
  startUiUpdates(async <T>(command: string) => {
    calls.push(command);
    if (command === "ui_check") return 12 as T;
    if (command === "ui_apply" && calls.length === 2) busy = true;
    return "" as T;
  }, () => busy, () => tabs);
  await tick(IDLE_MS);
  assert.deepEqual(calls, ["ui_check"]);
  page.visible = false;
  await tick(15_000);
  assert.deepEqual(calls, ["ui_check", "ui_apply", "ui_cancel"]);
  assert.equal(page.snapshot, "");
  assert.equal(page.reloads, 0);
  busy = false;
  await tick(15_000);
  assert.equal(page.reloads, 1);
  assert.deepEqual(JSON.parse(page.snapshot).tabs, tabs);
});

test("check now finds a signed update immediately, coalesces clicks and keeps the idle fallback", async (t) => {
  const { page, tick } = mockPage(t);
  page.visible = false;
  const calls: string[] = [];
  const ui = startUiUpdates(async <T>(command: string) => {
    calls.push(command);
    return (command === "ui_check" ? 23 : "") as T;
  }, () => false, () => ({}))!;
  await Promise.all([ui.check(), ui.check()]);
  assert.deepEqual(calls, ["ui_check"]);
  assert.equal(ui.get()?.id, 23);
  await tick(IDLE_MS);
  assert.deepEqual(calls, ["ui_check", "ui_apply"]);
  assert.equal(page.reloads, 1);
});

test("apply now bypasses idle and focus but guards drafts, active work and stale or duplicate clicks", async (t) => {
  const { page, tick } = mockPage(t);
  page.focused = true;
  page.visible = false;
  let busy = true;
  const calls: string[] = [];
  const ui = startUiUpdates(async <T>(command: string) => {
    calls.push(command);
    return (command === "ui_check" ? 12 : "") as T;
  }, () => busy, () => ({}))!;
  const seen: number[] = [];
  const unsubscribe = ui.subscribe(() => seen.push(ui.get()?.id ?? 0));
  await tick(16_000);
  assert.deepEqual(seen, [12]);
  unsubscribe();
  await ui.apply(12);
  assert.ok(ui.get()?.message);
  busy = false;
  page.input.value = "unsent message";
  await ui.apply(12);
  assert.match(ui.get()?.message ?? "", /保存/);
  page.input.value = "";
  await ui.apply(11);
  assert.deepEqual(calls, ["ui_check"]);
  await Promise.all([ui.apply(12), ui.apply(12)]);
  assert.deepEqual(calls, ["ui_check", "ui_apply"]);
  assert.equal(page.reloads, 1);
  assert.deepEqual(seen, [12]);
});
