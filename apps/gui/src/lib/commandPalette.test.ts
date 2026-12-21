import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyPaletteScope,
  filterPaletteItems,
  parsePaletteQuery,
  scorePaletteItem,
  subsequenceScore,
  type PaletteItem,
} from "./commandPalette.ts";

test("parsePaletteQuery detects scope prefixes and normalizes terms", () => {
  assert.deepEqual(parsePaletteQuery("  hello world "), {
    scope: "all",
    text: "hello world",
    terms: ["hello", "world"],
  });
  assert.deepEqual(parsePaletteQuery("> focus mode"), {
    scope: "commands",
    text: "focus mode",
    terms: ["focus", "mode"],
  });
  assert.deepEqual(parsePaletteQuery("@登录页"), {
    scope: "sessions",
    text: "登录页",
    terms: ["登录页"],
  });
  assert.deepEqual(parsePaletteQuery("#CrossAgents"), {
    scope: "projects",
    text: "crossagents",
    terms: ["crossagents"],
  });
});

test("subsequenceScore matches fuzzy abbreviations and rejects non-subsequences", () => {
  assert.ok(subsequenceScore("worktree", "wt") > 0);
  assert.ok(subsequenceScore("focus mode", "fm") > 0);
  assert.equal(subsequenceScore("focus", "zf"), 0);
});

test("filterPaletteItems ranks title prefix above substring and keywords, supporting multi-term AND", () => {
  const items: PaletteItem[] = [
    { id: "c1", group: "commands", title: "切换深色主题", keywords: ["dark", "theme"] },
    { id: "c2", group: "commands", title: "在独立 Git Worktree 中新建对话", keywords: ["new", "worktree", "branch"] },
    { id: "s1", group: "sessions", title: "修复登录 OAuth 按钮", subtitle: "CrossAgents · claude", priority: 10 },
    { id: "s2", group: "sessions", title: "OAuth 回调排查", subtitle: "api-server · codex", priority: 5 },
    { id: "p1", group: "projects", title: "CrossAgents", subtitle: "/Users/zheng/Code/CrossAgents" },
  ];

  // Title prefix (`oauth`) beats mid-string match (`修复登录 oauth 按钮`).
  const oauth = filterPaletteItems(items, "oauth");
  assert.equal(oauth.items[0].id, "s2");
  assert.equal(oauth.items[1].id, "s1");

  // Multi-term AND across title + subtitle.
  const multi = filterPaletteItems(items, "oauth claude");
  assert.deepEqual(multi.items.map((x) => x.id), ["s1"]);

  // Scope prefix `>` limits to commands even if sessions match.
  const cmdOnly = filterPaletteItems(items, "> wt");
  assert.deepEqual(cmdOnly.items.map((x) => x.id), ["c2"]);

  // Scope prefix `#` limits to projects.
  const projOnly = filterPaletteItems(items, "# cross");
  assert.deepEqual(projOnly.items.map((x) => x.id), ["p1"]);
});

test("filterPaletteItems respects empty limits in all mode and reveals hiddenWhenEmpty when searching or scoped", () => {
  const items: PaletteItem[] = [
    { id: "s1", group: "sessions", title: "A", priority: 1 },
    { id: "s2", group: "sessions", title: "B", priority: 2 },
    { id: "s3", group: "sessions", title: "C", priority: 3 },
    { id: "c1", group: "commands", title: "常用命令", priority: 5 },
    { id: "c2", group: "commands", title: "隐藏的次要命令", priority: 1, hiddenWhenEmpty: true },
  ];

  const empty = filterPaletteItems(items, "", { sessions: 2, commands: 5 });
  assert.deepEqual(empty.items.map((x) => x.id), ["s3", "s2", "c1"]);

  const scopedCommands = filterPaletteItems(items, ">");
  assert.deepEqual(scopedCommands.items.map((x) => x.id), ["c1", "c2"]);

  const searched = filterPaletteItems(items, "次要");
  assert.deepEqual(searched.items.map((x) => x.id), ["c2"]);
});

test("applyPaletteScope preserves query text while switching scope prefix", () => {
  assert.equal(applyPaletteScope("oauth", "sessions"), "@ oauth");
  assert.equal(applyPaletteScope("@ oauth", "commands"), "> oauth");
  assert.equal(applyPaletteScope("> oauth", "all"), "oauth");
  assert.equal(applyPaletteScope("", "projects"), "# ");
});

test("scorePaletteItem returns 0 when any term is missing", () => {
  const item: PaletteItem = { id: "x", group: "commands", title: "进入聚焦模式", keywords: ["focus"] };
  assert.ok(scorePaletteItem(item, ["focus"]) > 0);
  assert.equal(scorePaletteItem(item, ["focus", "missing"]), 0);
});
