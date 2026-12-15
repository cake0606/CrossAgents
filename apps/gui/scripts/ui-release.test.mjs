import {test} from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync} from "node:crypto";
import {pack,unpack} from "./ui-release.mjs";
test("UI package authenticates metadata and assets before decompression",()=>{
  const pair=generateKeyPairSync("ed25519");
  const data={revision:2,files:{"/index.html":"abc"}};
  const bytes=pack(pair.privateKey,data);
  assert.deepEqual(unpack(pair.publicKey,bytes),data);
  assert.throws(()=>unpack(generateKeyPairSync("ed25519").publicKey,bytes));
  bytes[bytes.length-1]^=1;
  assert.throws(()=>unpack(pair.publicKey,bytes));
});
