import assert from "node:assert/strict";
import { test } from "node:test";
import type { AccountQuota } from "@bindings/AccountQuota";
import type { RemoteNodeInfo } from "@bindings/RemoteNodeInfo";
import type { ConnectionState } from "../bridge";
import {
  homeRemoteNode,
  cleanAccountLabel,
  groupAccountsByDevice,
  isThisMachineNode,
  nodeDisplayName,
  nodeFullLabel,
  nodeRoleBadge,
  pickBestNode,
  sortNodesDeviceFirst,
} from "./nodeIdentity.ts";

function makeNode(overrides: Partial<RemoteNodeInfo> = {}): RemoteNodeInfo {
  return {
    id: "local",
    name: "local",
    os: "linux",
    arch: "x86_64",
    hostname: "linux-hub",
    shell: "bash",
    default_cwd: "/root",
    version: "0.4.10",
    connected_at: "2026-12-15T00:00:00Z",
    local: true,
    online: true,
    capabilities: [],
    plugins: [],
    ...overrides,
  };
}

function makeAccount(provider: string, id: string, label: string, node?: string, nodeName?: string): AccountQuota {
  return {
    account: { id, provider, label, home: "", codebuddy_site: null, created_at: "2026-12-15T00:00:00Z" },
    status: {
      logged_in: true,
      email: null,
      auth_mode: null,
      plan: null,
      subscription_until: null,
      rate_limits: [],
      limits: [],
      credits: null,
      reset_credits: [],
      limit_reached: false,
      as_of: null,
      note: null,
      source: "live",
    },
    models: [],
    agents: [],
    node,
    node_name: nodeName,
    node_online: true,
  };
}

const remoteConn: ConnectionState = {
  mode: "remote",
  bundledHub: true,
  defaultDeviceName: "MyMac",
  remote: {
    target: { host: "linux-hub" },
    via: "link",
    deviceName: "Mac",
    deviceId: "mac-dev-1",
    pairedAt: "2026-12-15T00:00:00Z",
  },
  shareNode: true,
  nodeStatus: "connected",
};

const localConn: ConnectionState = {
  mode: "local",
  bundledHub: true,
  defaultDeviceName: "MyMac",
};

test("remote mode identifies Mac node as 本机 and Linux hub as 中心 (never 本机)", () => {
  const linuxHub = makeNode({ id: "local", local: true, os: "linux", hostname: "VM-0-10-ubuntu" });
  const macNode = makeNode({ id: "mac-dev-1", local: false, name: "Mac", os: "macos", hostname: "Zheng-MBP" });
  const winNode = makeNode({ id: "win-dev-2", local: false, name: "WinPC", os: "windows", hostname: "DESKTOP-1" });

  assert.equal(isThisMachineNode(macNode, remoteConn), true);
  assert.equal(isThisMachineNode(linuxHub, remoteConn), false);
  assert.equal(isThisMachineNode(winNode, remoteConn), false);

  assert.equal(nodeRoleBadge(macNode, remoteConn), "本机");
  assert.equal(nodeRoleBadge(linuxHub, remoteConn), "中心");
  assert.equal(nodeRoleBadge(winNode, remoteConn), undefined);

  assert.equal(nodeFullLabel(macNode, remoteConn), "Mac（本机）");
  assert.equal(nodeFullLabel(linuxHub, remoteConn), "VM-0-10-ubuntu（中心）");
  assert.equal(nodeDisplayName(makeNode({ id: "local", local: true, hostname: "local" }), remoteConn), "linux-hub");

  // Local mode: local hub IS both 本机 and 中心
  assert.equal(isThisMachineNode(linuxHub, localConn), true);
  assert.equal(nodeRoleBadge(linuxHub, localConn), "本机 · 中心");
});

test("sortNodesDeviceFirst puts 本机 first, then 中心, then online, then offline", () => {
  const linuxHub = makeNode({ id: "local", local: true, hostname: "ubuntu" });
  const macNode = makeNode({ id: "mac-dev-1", local: false, name: "Mac", os: "macos", online: true });
  const winOnline = makeNode({ id: "win-1", local: false, name: "Win", os: "windows", online: true });
  const boxOffline = makeNode({ id: "box-2", local: false, name: "Box", os: "linux", online: false });

  const sorted = sortNodesDeviceFirst([boxOffline, linuxHub, winOnline, macNode], remoteConn);
  assert.deepEqual(
    sorted.map((n) => n.id),
    ["mac-dev-1", "local", "win-1", "box-2"],
  );
});

test("pickBestNode prefers Mac (本机) over Linux Hub in remote mode", () => {
  const linuxWithCli = makeNode({
    id: "local",
    local: true,
    plugins: [{ name: "codex", installed: true, version: "1.0", models: ["gpt-5"], efforts: [], efforts_by_model: {} }],
  });
  const macWithCli = makeNode({
    id: "mac-dev-1",
    local: false,
    name: "Mac",
    os: "macos",
    online: true,
    plugins: [{ name: "claude", installed: true, version: "2.0", models: ["claude-sonnet"], efforts: [], efforts_by_model: {} }],
  });
  const macEmpty = makeNode({ id: "mac-dev-1", local: false, name: "Mac", os: "macos", online: true, plugins: [] });

  assert.equal(pickBestNode([linuxWithCli, macWithCli], remoteConn), "mac-dev-1");
  assert.equal(pickBestNode([linuxWithCli, macEmpty], remoteConn, { preferSelfEvenIfEmpty: true }), "mac-dev-1");
  assert.equal(pickBestNode([linuxWithCli, macEmpty], remoteConn, { preferSelfEvenIfEmpty: false }), "");
});

test("cleanAccountLabel strips misleading 本机 prefix on non-local machines only", () => {
  assert.equal(cleanAccountLabel("本机 Codex 登录", true), "本机 Codex 登录");
  assert.equal(cleanAccountLabel("本机 Codex 登录", false), "Codex 登录");
  assert.equal(cleanAccountLabel("工作账号", false), "工作账号");
});

test("groupAccountsByDevice groups by device with 本机 first instead of by vendor", () => {
  const linuxHub = makeNode({ id: "local", local: true, os: "linux", hostname: "ubuntu" });
  const macNode = makeNode({ id: "mac-dev-1", local: false, name: "Mac", os: "macos", online: true });
  const accounts = [
    makeAccount("codex", "codex-hub", "本机 Codex 登录"),
    makeAccount("codex", "codex-mac", "本机 Codex 登录", "mac-dev-1", "Mac"),
    makeAccount("claude", "claude-mac", "本机 Claude 登录", "mac-dev-1", "Mac"),
  ];

  const groups = groupAccountsByDevice(accounts, [linuxHub, macNode], remoteConn);
  assert.deepEqual(
    groups.map((g) => ({ key: g.key, name: g.name, role: g.role, isThisMachine: g.isThisMachine, count: g.accounts.length })),
    [
      { key: "mac-dev-1", name: "Mac", role: "本机", isThisMachine: true, count: 2 },
      { key: "local", name: "ubuntu", role: "中心", isThisMachine: false, count: 1 },
    ],
  );
});

test("Home distinguishes automatic selection from an explicit centre choice", () => {
  const mac = makeNode({ id: "mac-dev-1", local: false, online: true });
  assert.equal(homeRemoteNode([mac], null, remoteConn), mac);
  assert.equal(homeRemoteNode([mac], "", remoteConn), undefined);
  assert.equal(homeRemoteNode([{ ...mac, online: false }], null, remoteConn), undefined);
  assert.equal(homeRemoteNode([mac], null, localConn), undefined);
});
