import assert from "node:assert/strict";
import { test } from "node:test";
import type { TranscriptTurn } from "@bindings/TranscriptTurn";
import { findInTurns, matchingOffsets } from "./sessionFind.ts";

const turn = (message_id: string, input: string, items: TranscriptTurn["items"] = []): TranscriptTurn => ({
  message_id, input, items, from: { kind: "human" }, sent_at: "2026-03-01T09:00:00Z",
  started_at: null, completed_at: null, stop_reason: null,
});

test("literal non-overlapping matches use offsets in the original UTF-16 text", () => {
  assert.deepEqual(matchingOffsets("İ猫😺Foo猫foo", "fOo"), [4, 8]);
  assert.deepEqual(matchingOffsets("İ猫😺Foo猫foo", "猫"), [1, 7]);
  assert.deepEqual(matchingOffsets("aaaaa", "AA"), [0, 2]);
  const symbols = "(a)*.[]?^$+{}|/\\";
  assert.deepEqual(matchingOffsets("a" + symbols, symbols), [1]);
  assert.deepEqual(matchingOffsets("中文", "文"), [1]);
});

test("empty searches have no hits; no transcript is also valid", () => {
  for (const query of ["", "   "]) {
    assert.deepEqual(matchingOffsets("a   b", query), []);
    assert.deepEqual(findInTurns([turn("1", "a   b")], query), []);
  }
  assert.deepEqual(findInTurns([], "abc"), []);
});

test("each occurrence is addressable in transcript order, even far outside the rendered window", () => {
  const old = turn("old", "iD id", [
    { type: "output", stream: "thought", text: "id" },
    { type: "output", stream: "text", text: "**ID**" },
    { type: "steer", message_id: "s", text: "id **id**", read: false },
    { type: "output", stream: "text", text: "Id" },
  ]);
  const middle = Array.from({ length: 500 }, (_, n) => turn(String(n), "无关"));
  const recent = turn("recent", "", [
    { type: "output", stream: "text", text: "" },
    { type: "steer", message_id: "s2", text: "", read: true },
    { type: "output", stream: "text", text: "id" },
  ]);
  assert.deepEqual(findInTurns([old, ...middle, recent], "id"), [
    { turn: "old", part: 0, occurrence: 0 },
    { turn: "old", part: 0, occurrence: 1 },
    { turn: "old", part: 1, occurrence: 0 },
    { turn: "old", part: 2, occurrence: 0 },
    { turn: "old", part: 2, occurrence: 1 },
    { turn: "old", part: 3, occurrence: 0 },
    { turn: "recent", part: 2, occurrence: 0 },
  ]);
});

test("phrases span formatted text and links but not separate blocks, table cells or media", () => {
  const message = turn("a", [
    "# 搜**索**[范围](https://hidden.test)",
    "", "> - 搜索[范围](docs/hidden.md)", "  - 别项", "",
    "| 搜索范围 | 搜索 |", "| --- | --- |", "| 范围 | 搜索`范围` |",
    "", "搜索![hidden](hidden.png)范围", "搜索![hidden](hidden.mp4)范围",
    "", "搜索", "", "范围",
    "", "~~~js", "const test = '**搜索范围**';", "~~~",
    "", "~~~MeRmAiD", "graph TD; hidden --> hidden", "~~~",
  ].join("\n"));
  assert.deepEqual(findInTurns([message], "搜索范围").map(hit => hit.occurrence), [0, 1, 2, 3, 4]);
  assert.equal(findInTurns([message], "**搜索范围**").length, 1);
  assert.deepEqual(findInTurns([message], "hidden"), []);
});

test("recruit messages stay plain text, older inputs without senders use Markdown", () => {
  const message = turn("first", "改**这里**");
  const messages: TranscriptTurn[] = [
    { ...message, from: null },
    { ...message, message_id: "peer", from: { kind: "agent", agent_id: "A" } },
    { ...message, message_id: "notice", from: { kind: "notice" } },
  ];
  assert.deepEqual(findInTurns(messages, "改这里").map(hit => hit.turn), ["first"]);
  assert.deepEqual(findInTurns(messages, "**这里**").map(hit => hit.turn), ["peer", "notice"]);
});

test("metadata, tools, permissions, warnings and errors neither match nor consume part numbers", () => {
  const message = turn("t", "", [
    { type: "tool_call", tool_call_id: "x", title: "hidden", kind: "execute", status: "completed", output: "hidden" },
    { type: "permission", kind: "run", title: "hidden", decision: "allow" },
    { type: "warning", message: "hidden" },
    { type: "error", message: "hidden" },
    { type: "output", stream: "text", text: "👍" },
  ]);
  message.reply_excerpt = "hidden";
  message.notices = ["hidden"];
  message.attachments = [{ id: "1", name: "hidden", mime: "text/plain", path: "hidden", size: 2 }];
  assert.deepEqual(findInTurns([message], "hidden"), []);
  assert.deepEqual(findInTurns([message], "👍"), [{ turn: "t", part: 0, occurrence: 0 }]);
});

test("an immutable turn replacement with the same id refreshes the cached text", () => {
  const before = turn("stable", "你好", [{ type: "output", stream: "text", text: "今" }]);
  assert.deepEqual(findInTurns([before], "今天"), []);
  const after = turn("stable", "你好", [{ type: "output", stream: "text", text: "今天" }]);
  assert.deepEqual(findInTurns([after], "今天"), [{ turn: "stable", part: 1, occurrence: 0 }]);
  assert.deepEqual(findInTurns([before], "今天"), []);
});
