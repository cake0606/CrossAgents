import { test } from "node:test";
import assert from "node:assert/strict";
import { restartRoute, startRestartHandoff } from "./restart.ts";

test("a desktop restart resumes only a fresh project route, never a pending deletion", () => {
  const resume = (route: string, time = 0) => restartRoute(JSON.stringify({ route, time }), 100);
  for (const route of ["#/s/a", "#/w/%2FUsers%2Fdemo", "#/runs/r/tasks/t", "#/work/w/r", "#/git/repo"]) {
    assert.equal(resume(route), route);
  }
  assert.equal(resume("#/runs/r/delete"), "#/runs/r");
  for (const route of ["#/settings/about", "#/s/%", "#/s/", "https://example.org/"]) assert.equal(resume(route), "");
  assert.equal(resume("#/s/a", -300_000), "");
  assert.equal(resume("#/s/a", 200), "");
  assert.equal(restartRoute("{", 0), "");
});

test("an explicit restart from About returns to the project once, and failure clears the handoff", async t => {
  let saved = "";
  let hashChange = () => {};
  const location = { hash: "#/s/current" };
  const globals = {
    window: { addEventListener(_: string, fn: () => void) { hashChange = fn; } },
    location,
    history: { replaceState(_: null, _title: string, route: string) { location.hash = route; } },
    localStorage: {
      getItem: () => saved,
      setItem(_: string, value: string) { saved = value; },
      removeItem() { saved = ""; },
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const restart = startRestartHandoff();
  location.hash = "#/settings/about";
  hashChange();
  await assert.rejects(restart(async () => { throw new Error("failed install"); }));
  assert.equal(saved, "");
  await restart(async () => {});
  location.hash = "";
  startRestartHandoff();
  assert.equal(location.hash, "#/s/current");
  assert.equal(saved, "");
});
