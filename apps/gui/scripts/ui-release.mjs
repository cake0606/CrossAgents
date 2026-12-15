// Local release by default. Keys never enter the client, repo, or published output.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync } from "node:fs";
import { join, resolve, relative, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { gzipSync, gunzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("../", import.meta.url));
const keyPath = process.env.CROSSAGENTS_UI_KEY || join(homedir(), ".config/crossagents/ui-ed25519.pem");
const channel = process.env.CROSSAGENTS_UI_CHANNEL || "preview";
assert(["preview","stable"].includes(channel));
const shell = JSON.parse(readFileSync(join(root, "package.json"))).version;
const dir = process.env.CROSSAGENTS_UI_DIR || join(root, "dist-ui");
const prefix = "ui-v1-" + shell + "-" + channel;
function atomic(path, data) {
  mkdirSync(dirname(path), {recursive:true});
  const tmp = path+"."+process.pid+".tmp";
  writeFileSync(tmp, data, {flag:"wx", mode:0o600});
  renameSync(tmp,path);
}
function collect(base, dir=base, files={}) {
  for (const entry of readdirSync(dir,{withFileTypes:true})) {
    const path=join(dir,entry.name);
    if(entry.isDirectory()) collect(base,path,files);
    else {
      assert(entry.isFile());
      const name="/"+relative(base,path).split(sep).join("/");
      assert(!name.endsWith(".map"));
      files[name]=readFileSync(path).toString("base64");
    }
  }
  return files;
}
export function pack(key, payload) {
  const body=gzipSync(JSON.stringify(payload),{level:6});
  const signed=Buffer.concat([sign(null,body,key),body]);
  assert(signed.length < 24*1024*1024);
  return signed;
}
export function unpack(key, data) {
  assert(verify(null,data.subarray(64),key,data.subarray(0,64)));
  return JSON.parse(gunzipSync(data.subarray(64),{maxOutputLength:64*1024*1024}));
}
function main(action) {
  if(action==="init") {
    mkdirSync(dirname(keyPath),{recursive:true,mode:0o700});
    const { privateKey }=generateKeyPairSync("ed25519");
    writeFileSync(keyPath,privateKey.export({type:"pkcs8",format:"pem"}),{flag:"wx",mode:0o600});
  }
  const key=createPrivateKey(readFileSync(keyPath));
  const pub=createPublicKey(key);
  assert.equal(pub.asymmetricKeyType,"ed25519");
  const pin=pub.export({format:"jwk"}).x;
  if(action==="init" || action==="pin") return console.log(pin);
  assert.equal(process.env.CROSSAGENTS_UI_PUBKEY,pin,"signer must match the shell pin");
  const file=join(dir,prefix+".bin");
  if(action==="verify") return console.log(unpack(pub,readFileSync(file)).revision);
  assert.equal(action,"release");
  const revision=Number(process.env.CROSSAGENTS_UI_REVISION || Date.now());
  assert(Number.isSafeInteger(revision) && revision>0);
  const files=collect(join(root,"dist-tauri"));
  const html=Buffer.from(files["/index.html"],"base64").toString();
  assert(html.includes('name="ui-revision" content="'+revision+'"'),"build revision does not match");
  assert(html.includes("ipc:") && html.includes("Content-Security-Policy"));
  const commit=execFileSync("git",["rev-parse","HEAD"],{cwd:root,encoding:"utf8"}).trim();
  const signed=pack(key,{schema:1,channel,shell,revision,commit,files});
  assert.equal(unpack(pub,signed).revision,revision);
  atomic(file,signed);
  atomic(join(dir,prefix+".rev"),String(revision));
  console.log("Published",prefix,revision,signed.length,"bytes");
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) main(process.argv[2]);
