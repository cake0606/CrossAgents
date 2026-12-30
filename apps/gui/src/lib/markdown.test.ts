import assert from "node:assert/strict";
import { test } from "node:test";
import { parseBlocks, parseInline, softBreaks } from "./markdown.ts";

test("a document's hard-wrapped lines join into one paragraph", () => {
  assert.equal(softBreaks("one line"), "one line");
  assert.equal(softBreaks("wrapped\n  here"), "wrapped here");
  assert.equal(softBreaks("中文换行\n接着写"), "中文换行接着写");
  assert.equal(softBreaks("中文 end\nnext"), "中文 end next");
  assert.equal(softBreaks("hard  \nbreak"), "hard\nbreak");
  assert.equal(softBreaks("hard\\\nbreak"), "hard\nbreak");
});

test("a bullet list with bold and code, like the model list in a reply", () => {
  const blocks = parseBlocks("我能确认的是：\n\n- **Fable 5.1**（`claude-fable-5-1`）\n- **Opus 5.5**（`claude-opus-5-5`）");
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks[0], { t: "p", text: "我能确认的是：" });
  const list = blocks[1];
  assert.equal(list.t, "list");
  if (list.t !== "list") return;
  assert.equal(list.ordered, false);
  assert.equal(list.items.length, 2);
  assert.deepEqual(parseInline(list.items[0].text), [
    { t: "strong", children: [{ t: "text", text: "Fable 5.1" }] },
    { t: "text", text: "（" },
    { t: "code", text: "claude-fable-5-1" },
    { t: "text", text: "）" },
  ]);
});

test("a list right after a paragraph line, without a blank line", () => {
  const blocks = parseBlocks("步骤：\n1. 拉代码\n2. 跑测试");
  assert.deepEqual(blocks.map((b) => b.t), ["p", "list"]);
  const list = blocks[1];
  if (list.t === "list") {
    assert.equal(list.ordered, true);
    assert.deepEqual(list.items.map((x) => x.text), ["拉代码", "跑测试"]);
  }
});

test("nested lists and numbered starts", () => {
  const [list] = parseBlocks("3. 外层\n   - 内层 a\n   - 内层 b\n4. 下一个");
  assert.equal(list.t, "list");
  if (list.t !== "list") return;
  assert.equal(list.start, 3);
  assert.equal(list.items.length, 2);
  const inner = list.items[0].children[0];
  assert.equal(inner.t, "list");
  if (inner.t === "list") assert.deepEqual(inner.items.map((x) => x.text), ["内层 a", "内层 b"]);
});

test("a longer fence holds a shorter one, and an info string does not close it", () => {
  const nested = parseBlocks("````markdown\n看这段：\n```text\nhello\n```\n````\n\n后面");
  assert.deepEqual(nested, [
    { t: "code", lang: "markdown", text: "看这段：\n```text\nhello\n```" },
    { t: "p", text: "后面" },
  ]);
  // Inside a ``` block, a ```text line is content, not a closer.
  assert.deepEqual(parseBlocks("```\na\n```text\nb\n```"), [{ t: "code", lang: "", text: "a\n```text\nb" }]);
  // Tildes and backticks do not close each other; extra info words are ignored for the language.
  assert.deepEqual(parseBlocks("~~~\n```\n~~~"), [{ t: "code", lang: "", text: "```" }]);
  assert.deepEqual(parseBlocks("```mermaid title=x\nflowchart TB\n```"), [{ t: "code", lang: "mermaid", text: "flowchart TB" }]);
  // An indented fence strips its own indentation from the body.
  assert.deepEqual(parseBlocks("  ```\n  x\n    y\n  ```"), [{ t: "code", lang: "", text: "x\n  y" }]);
});

test("headings, fences, quotes, rules and tables", () => {
  const blocks = parseBlocks("## 结论\n\n```rust\nfn main() {}\n```\n\n> 引用\n\n---\n\n| 模型 | 价格 |\n|:--|--:|\n| Haiku | 低 |");
  assert.deepEqual(blocks.map((b) => b.t), ["h", "code", "quote", "hr", "table"]);
  assert.deepEqual(blocks[1], { t: "code", lang: "rust", text: "fn main() {}" });
  const table = blocks[4];
  if (table.t === "table") {
    assert.deepEqual(table.head, ["模型", "价格"]);
    assert.deepEqual(table.align, ["left", "right"]);
    assert.deepEqual(table.rows, [["Haiku", "低"]]);
  }
});

test("inline: italic, strikethrough, safe links, snake_case stays text", () => {
  assert.deepEqual(parseInline("*斜体* ~~删除~~"), [
    { t: "em", children: [{ t: "text", text: "斜体" }] },
    { t: "text", text: " " },
    { t: "del", children: [{ t: "text", text: "删除" }] },
  ]);
  assert.deepEqual(parseInline("[文档](https://example.com)"), [{ t: "link", href: "https://example.com", children: [{ t: "text", text: "文档" }] }]);
  assert.deepEqual(parseInline("[x](javascript:alert(1))"), [{ t: "text", text: "[x](javascript:alert(1))" }]);
  assert.deepEqual(parseInline("call agent_list now"), [{ t: "text", text: "call agent_list now" }]);
  assert.deepEqual(parseInline("2 * 3 * 4"), [{ t: "text", text: "2 * 3 * 4" }]);
});

test("inline: images by local path or embedded; web addresses stay links; the rest stays text", () => {
  assert.deepEqual(parseInline("看 ![面板](C:/tmp/shot.png) 这里"), [
    { t: "text", text: "看 " },
    { t: "image", alt: "面板", path: "C:/tmp/shot.png" },
    { t: "text", text: " 这里" },
  ]);
  assert.deepEqual(parseInline("![](docs/a.png)"), [{ t: "image", alt: "", path: "docs/a.png" }]);
  assert.deepEqual(parseInline("![x](data:image/png;base64,YWJj)"), [{ t: "image", alt: "x", src: "data:image/png;base64,YWJj" }]);
  assert.deepEqual(parseInline("![x](https://a.test/b.png)"), [{ t: "link", href: "https://a.test/b.png", children: [{ t: "text", text: "x" }] }]);
  assert.deepEqual(parseInline("![x](javascript:alert)"), [{ t: "text", text: "![x](javascript:alert)" }]);
  assert.deepEqual(parseInline("`![x](a.png)`"), [{ t: "code", text: "![x](a.png)" }]);
});

test("inline: links to local files become file nodes, with their line", () => {
  assert.deepEqual(parseInline("见 [main.rs](crates/cli/src/main.rs:12)"), [
    { t: "text", text: "见 " },
    { t: "file", path: "crates/cli/src/main.rs", line: 12, children: [{ t: "text", text: "main.rs" }] },
  ]);
  assert.deepEqual(parseInline("[说明](docs/cli.md#L3)"), [{ t: "file", path: "docs/cli.md", line: 3, children: [{ t: "text", text: "说明" }] }]);
  assert.deepEqual(parseInline("[todo](C:/work/notes/todo.md)"), [{ t: "file", path: "C:/work/notes/todo.md", children: [{ t: "text", text: "todo" }] }]);
  assert.deepEqual(parseInline("[`api.rs`](file:///C:/work/crates/hub/src/api.rs#L12)"), [
    { t: "file", path: "C:/work/crates/hub/src/api.rs", line: 12, children: [{ t: "code", text: "api.rs" }] },
  ]);
  assert.deepEqual(parseInline("[x](file://evil.com/share/a.rs)"), [{ t: "text", text: "[x](file://evil.com/share/a.rs)" }]);
  assert.deepEqual(parseInline("[x](vbscript:msgbox)"), [{ t: "text", text: "[x](vbscript:msgbox)" }]);
});

test("inline: audio, video, pdf and text embeds become media nodes", () => {
  assert.deepEqual(parseInline("听这段 ![TTS 语音](out/tts.mp3)"), [
    { t: "text", text: "听这段 " },
    { t: "media", kind: "audio", alt: "TTS 语音", path: "out/tts.mp3" },
  ]);
  assert.deepEqual(parseInline("点播 [演示录音](C:/tmp/voice.wav)"), [
    { t: "text", text: "点播 " },
    { t: "media", kind: "audio", alt: "演示录音", path: "C:/tmp/voice.wav" },
  ]);
  assert.deepEqual(parseInline("![演示](demo.mp4)"), [{ t: "media", kind: "video", alt: "演示", path: "demo.mp4" }]);
  assert.deepEqual(parseInline("![报告](docs/report.pdf)"), [{ t: "media", kind: "pdf", alt: "报告", path: "docs/report.pdf" }]);
  assert.deepEqual(parseInline("![摘要](summary.txt)"), [{ t: "media", kind: "text", alt: "摘要", path: "summary.txt" }]);
  assert.deepEqual(parseInline("![打包](dist/out.zip)"), [{ t: "media", kind: "file", alt: "打包", path: "dist/out.zip" }]);
});

test("release URLs, balanced parentheses and remote files are browser links, never local media", () => {
  const url = "https://github.com/cake0606/CrossAgents/releases/download/v1/test_(arm64).zip?a=1&b=2#asset";
  const label = { t: "text", text: url };
  const link = { t: "link", href: url, children: [label] };
  assert.deepEqual(parseInline("[" + url + "](" + url + ")"), [link]);
  assert.deepEqual(parseInline("下载：" + url + "。"), [{ t: "text", text: "下载：" }, link, { t: "text", text: "。" }]);
  assert.deepEqual(parseInline("`" + url + "`"), [{ t: "code", text: url }]);
  assert.equal(parseInline("[报告](https://example.org/1.pdf)")[0].t, "link");
});

test("archives get a download card; previewable documents and line references stay clickable", () => {
  assert.deepEqual(parseInline("[下载](dist/test%201.zip)"), [{ t: "media", kind: "file", alt: "下载", path: "dist/test 1.zip" }]);
  for (const path of ["a.pdf", "a.DOCX", "a.xlsx", "a.pptx", "a.png", "a.zip:42"]) {
    assert.equal(parseInline("[文件](" + path + ")")[0].t, "file");
  }
});
