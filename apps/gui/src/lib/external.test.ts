import { test } from "node:test";
import assert from "node:assert/strict";
import { launchExternal } from "./external.ts";

test("opens release links verbatim via the shell and surfaces opener failures", async () => {
  const url = "https://github.com/cake0606/CrossAgents/releases/download/personal-v0.3.43/CrossAgents-Personal-0.3.43-x64-setup.exe?ref=a%20b&v=1#download";
  const calls: string[] = [];
  const open = async (href: string) => calls.push(href);
  await launchExternal(url, open);
  for (const unsafe of ["javascript:alert(1)", "file:///tmp/a", "blob:https://example.org/test", "https://user:pass@example.org/"]) {
    await assert.rejects(launchExternal(unsafe, open));
  }
  assert.deepEqual(calls, [url]);
  await assert.rejects(launchExternal(url, async () => { throw new Error("no browser"); }), /no browser/);
});
