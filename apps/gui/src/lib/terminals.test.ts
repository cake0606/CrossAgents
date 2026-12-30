import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_TERMINAL_DOCK, fromBase64, openTerminalDock, takeBatch, terminalFontFamily, terminalFontKey, termLabels } from "./terminals.ts";
import type { Docks } from "./docks.ts";

test("new terminals default to the right; the toggle folds only a visible terminal's dock", () => {
  assert.equal(DEFAULT_TERMINAL_DOCK, "right");
  const layout: Docks = {
    right: { tabs: ["web:1", "term:right"], active: "term:right", open: true },
    bottom: { tabs: ["term:bottom"], active: "term:bottom", open: true },
  };
  assert.equal(openTerminalDock(layout, () => true, false, null, true), "right");
  assert.equal(openTerminalDock(layout, (tab) => tab !== "term:right", false, null, true), "bottom");
  assert.equal(openTerminalDock(layout, () => true, true, "term:bottom", true), "right");
  assert.equal(openTerminalDock(layout, () => true, true, "term:bottom", false), null);
  assert.equal(openTerminalDock(layout, () => true, true, "web:1", true), null);
});

test("what was typed meanwhile goes together, in order", () => {
  const queue = ["a", "b", "c"];
  assert.equal(takeBatch(queue), "abc");
  assert.deepEqual(queue, []);
});

test("a batch stops before a piece that would not fit", () => {
  const queue = ["aaa", "bbbb", "c"];
  assert.equal(takeBatch(queue, 5), "aaa");
  assert.equal(takeBatch(queue, 5), "bbbbc");
  assert.deepEqual(queue, []);
});

test("a paste over the limit goes in parts", () => {
  const queue = ["abcdefgh"];
  assert.equal(takeBatch(queue, 3), "abc");
  assert.equal(takeBatch(queue, 3), "def");
  assert.equal(takeBatch(queue, 3), "gh");
});

test("a part never ends inside a surrogate pair", () => {
  const queue = ["ab😀cd"];
  assert.equal(takeBatch(queue, 3), "ab");
  assert.equal(takeBatch(queue, 3), "😀c");
  assert.equal(takeBatch(queue, 3), "d");
});

test("output keeps bytes that are not text on their own", () => {
  assert.deepEqual([...fromBase64(Buffer.from([0xe4, 0xb8]).toString("base64"))], [0xe4, 0xb8]);
});

test("terminals are numbered within their project", () => {
  const labels = termLabels([
    { id: "a", project: "p" },
    { id: "b", project: "q" },
    { id: "c", project: "p" },
  ]);
  assert.deepEqual([labels.get("a"), labels.get("b"), labels.get("c")], ["终端", "终端", "终端 2"]);
});

test("terminal font preferences preserve the existing fallback and Windows Nerd Font aliases", () => {
  const base = '"JetBrains Mono", "CA CJK", monospace';
  const nerd = terminalFontFamily("nerd", base);
  assert.equal(nerd, `"JetBrainsMono Nerd Font Mono", "JetBrainsMono NFM", ${base}`);
  assert.equal(terminalFontFamily("consolas", base), `Consolas, ${nerd}`);
  assert.equal(terminalFontFamily("jetbrains", base), base);
  assert.equal(terminalFontFamily("jetbrains", ""), "monospace");
});

test("an older or malformed theme cannot supply arbitrary font CSS", () => {
  for (const key of [undefined, null, "Consolas; color:red", 3]) assert.equal(terminalFontKey(key), "nerd");
  for (const key of ["consolas", "nerd", "jetbrains"]) assert.equal(terminalFontKey(key), key);
});
