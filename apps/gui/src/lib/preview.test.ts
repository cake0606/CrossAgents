import assert from "node:assert/strict";
import { test } from "node:test";
import type { TranscriptTurn } from "@bindings/TranscriptTurn";
import { binaryPreview, outputPath, previewKind, watchRevision } from "./preview.ts";

test("editable presentation takes precedence over exports and screenshots", () => {
  const turn = { items: [{type: "output", stream: "text", text:
    "![PPT](out/北岸%20出行.PPTX) ![PDF](out/report.pdf) ![image](shot.png)"}] } as TranscriptTurn;
  assert.equal(outputPath(turn), "out/北岸 出行.PPTX");
  assert.equal(previewKind("out/北岸 出行.PPTX"), "pages");
  assert.equal(binaryPreview("a.md"), false);
  assert.equal(previewKind("a.pptx.exe"), undefined);
});

test("follows edits but skips reads, temporary locks, failed tools and remote links", () => {
  const turn = { items: [
    { type: "tool_call", title: "Write report.pptx", status: "failed", kind: "edit" },
    { type: "tool_call", title: "Read test.pdf", status: "completed", kind: "read" },
    { type: "tool_call", title: "Edit out/~$report.pptx", status: "completed", kind: "edit" },
    { type: "output", stream: "text", text: "![a](https://example.org/a.png) [docs](README.md)" },
    { type: "output", stream: "thought", text: "![x](thinking.png)" },
  ] } as TranscriptTurn;
  assert.equal(outputPath(turn), undefined);
  turn.items.push({type:"tool_call", tool_call_id:"ok", title:"Edit out/图.png", kind:"edit", status:"completed"});
  assert.equal(outputPath(turn), "out/图.png");
  assert.equal(outputPath({ ...turn, diff: { files: [{path:"report.docx", added:0, removed:0}] } } as TranscriptTurn), "report.docx");
});

test("continuous saves coalesce, a stopped watcher ignores late probes", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const values = ["a", "b", "c", "c", "c", "d"];
  const seen: string[] = [];
  let calls = 0;
  const stop = watchRevision(async () => ({version: values[calls++]}), v => seen.push(v), err => { throw err; });
  for (let i=0; i<5; i++) {
    await Promise.resolve();
    t.mock.timers.tick(1000);
  }
  stop();
  await Promise.resolve();
  t.mock.timers.tick(5000);
  assert.deepEqual(seen, ["c"]);
  assert.equal(calls, 6);
});

test("a slow connection cannot stack up polls or render after close", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  let resolve!: (value: {version: string}) => void;
  let calls = 0;
  const stop = watchRevision(() => {
    calls++;
    return new Promise(done => {resolve = done;});
  }, () => assert.fail("late render"), err => { throw err; });
  t.mock.timers.tick(10000);
  stop();
  resolve({ version: "v1" });
  await Promise.resolve();
  t.mock.timers.tick(10000);
  assert.equal(calls, 1);
});

test("a running script can announce a saved workspace file, not a web address", () => {
  const turn = {items: [{ type: "tool_call", kind: "execute", status: "in_progress",
    output: "Preview: out/新版 幻灯片.pptx\nPreview: https://example.org/x.pptx\n" }]} as TranscriptTurn;
  assert.equal(outputPath(turn), "out/新版 幻灯片.pptx");
});
