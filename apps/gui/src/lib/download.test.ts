import { test } from "node:test";
import assert from "node:assert/strict";
import { saveNative } from "./download.ts";

test("native Save As writes ordered bounded chunks and commits once, including empty files", async () => {
  for (const size of [0, 800_003]) {
    const bytes = Uint8Array.from({ length: size }, (_, i) => i % 256);
    const parts: Buffer[] = [];
    let finished = false;
    const name = "项目 1.zip";
    await saveNative(async <T>(command: string, args: Record<string, unknown>) => {
      assert.equal(finished, false);
      if (command === "download_begin") {
        assert.deepEqual(args, { name, size });
        return "test" as T;
      }
      if (command === "download_write") {
        assert.equal(args.id, "test");
        assert.equal(args.offset, Buffer.concat(parts).length);
        assert.ok(String(args.data).length <= 1024 * 1024);
        parts.push(Buffer.from(String(args.data), "base64"));
      } else {
        assert.equal(command, "download_finish");
        assert.deepEqual(args, { id: "test", commit: true });
        finished = true;
      }
      return undefined as T;
    }, new Blob([bytes]), name);
    assert.ok(finished);
    assert.deepEqual(Buffer.concat(parts), Buffer.from(bytes));
  }
});

test("cancel never starts a write; a failed write aborts rather than committing", async () => {
  const file = new Blob(["test"]);
  await saveNative(async <T>(command: string) => {
    assert.equal(command, "download_begin");
    return null as T;
  }, file, "out.pdf");
  const calls: string[] = [];
  await assert.rejects(saveNative(async <T>(command: string, args: Record<string, unknown>) => {
    calls.push(command);
    if (command === "download_write") throw new Error("disk full");
    if (command === "download_finish") assert.equal(args.commit, false);
    return "test" as T;
  }, file, "out.pdf"), /disk full/);
  assert.deepEqual(calls, ["download_begin", "download_write", "download_finish"]);
});
