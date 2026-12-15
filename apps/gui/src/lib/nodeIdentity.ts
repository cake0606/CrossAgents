// Device-first identity, naming, ordering, and account grouping helpers.
//
// In CrossAgents, `node.local === true` means "the machine running the Hub", NOT necessarily
// "the computer in front of the person". When a Mac desktop client connects to a Linux Hub
// (`connection.mode === "remote"`), the Linux server is "中心" and this Mac (when registered as
// an execution node with `node.id === connection.remote.deviceId`) is "本机".

import type { AccountQuota } from "@bindings/AccountQuota";
import type { RemoteNodeInfo } from "@bindings/RemoteNodeInfo";
import type { ConnectionState } from "../bridge";

export type NodeOs = "windows" | "macos" | "linux" | undefined;

export function normalizeOs(os?: string | null): NodeOs {
  const v = os?.trim().toLowerCase();
  if (v === "windows") return "windows";
  if (v === "macos" || v === "darwin") return "macos";
  if (v === "linux") return "linux";
  return undefined;
}

/** Whether this window is connected to a remote Hub (rather than its own local Hub). */
export function isRemoteHubMode(conn?: ConnectionState | null): boolean {
  return conn?.mode === "remote";
}

/** Whether `node` is the Hub server machine itself (`node.local === true`). */
export function isCentreNode(node: Pick<RemoteNodeInfo, "local"> | undefined | null): boolean {
  return !!node?.local;
}

/**
 * Whether `node` is THIS computer (the one running this GUI window):
 * - In local mode: the local Hub (`node.local === true`).
 * - In remote mode: the execution node matching `conn.remote.deviceId`.
 */
export function isThisMachineNode(
  node: Pick<RemoteNodeInfo, "id" | "local"> | undefined | null,
  conn?: ConnectionState | null,
): boolean {
  if (!node) return false;
  if (!isRemoteHubMode(conn)) return node.local;
  const selfId = conn?.remote?.deviceId?.trim();
  return !node.local && !!selfId && node.id === selfId;
}

/** Normalized API `node` query param value (`""` for the Hub machine, otherwise the node id). */
export function nodeApiParam(node: Pick<RemoteNodeInfo, "id" | "local">): string {
  return node.local ? "" : node.id;
}

/** Human-readable machine name; never calls a remote Hub "本机". */
export function nodeDisplayName(
  node: Pick<RemoteNodeInfo, "id" | "name" | "hostname" | "local"> | undefined | null,
  conn?: ConnectionState | null,
): string {
  if (!node) {
    if (isRemoteHubMode(conn)) return conn?.remote?.target.host || "远程中心";
    return conn?.defaultDeviceName?.trim() || "本机";
  }
  if (!node.local) {
    return node.name?.trim() || node.hostname?.trim() || node.id;
  }
  const host = node.hostname?.trim();
  if (host && host.toLowerCase() !== "local") return host;
  if (isRemoteHubMode(conn)) return conn?.remote?.target.host || "远程中心";
  return conn?.defaultDeviceName?.trim() || "本机";
}

/** Short role badge distinguishing "本机" (this computer) from "中心" (Hub server). */
export function nodeRoleBadge(
  node: Pick<RemoteNodeInfo, "id" | "local"> | undefined | null,
  conn?: ConnectionState | null,
): string | undefined {
  if (!node) return undefined;
  const self = isThisMachineNode(node, conn);
  const centre = isCentreNode(node);
  if (self && centre) return "本机 · 中心";
  if (self) return "本机";
  if (centre) return "中心";
  return undefined;
}

/** Compact label for dropdowns/headers, e.g. `Mac（本机）` or `ubuntu-hub（中心）`. */
export function nodeFullLabel(
  node: Pick<RemoteNodeInfo, "id" | "name" | "hostname" | "local"> | undefined | null,
  conn?: ConnectionState | null,
): string {
  const name = nodeDisplayName(node, conn);
  const role = nodeRoleBadge(node, conn);
  if (!role) return name;
  if (name === "本机" && role.startsWith("本机")) return role;
  return `${name}（${role}）`;
}

/**
 * Sorts nodes device-first from this user's perspective:
 * 1. This machine ("本机") first — Mac in remote mode, or local Hub in local mode
 * 2. The Hub server ("中心") when in remote mode
 * 3. Other online execution nodes (alphabetical)
 * 4. Offline execution nodes (alphabetical)
 */
export function sortNodesDeviceFirst<
  T extends Pick<RemoteNodeInfo, "id" | "name" | "hostname" | "local" | "online">,
>(nodes: readonly T[], conn?: ConnectionState | null): T[] {
  const rank = (n: T): number => {
    if (isThisMachineNode(n, conn)) return 0;
    if (isCentreNode(n)) return 1;
    if (n.online) return 2;
    return 3;
  };
  return [...nodes].sort((a, b) => {
    const rd = rank(a) - rank(b);
    if (rd !== 0) return rd;
    return nodeDisplayName(a, conn).localeCompare(nodeDisplayName(b, conn), "zh-CN");
  });
}

/**
 * Picks the default target node (`""` for Hub machine, otherwise remote node id):
 * - In remote mode: prefer THIS machine first when it is registered (and online, or if
 *   `preferSelfEvenIfEmpty` is true), so Mac users don't land on a Linux Hub labeled "本机".
 * - Otherwise prefer the first node (in device-first order) with installed CLIs, then online.
 */
export function pickBestNode(
  nodes: readonly RemoteNodeInfo[],
  conn?: ConnectionState | null,
  options?: { preferSelfEvenIfEmpty?: boolean },
): string {
  const sorted = sortNodesDeviceFirst(nodes, conn);
  if (!sorted.length) return "";
  const hasCli = (n: RemoteNodeInfo) => (n.plugins ?? []).some((p) => p.installed);
  const self = sorted.find((n) => isThisMachineNode(n, conn));
  if (self) {
    if (options?.preferSelfEvenIfEmpty) return nodeApiParam(self);
    if (self.online && hasCli(self)) return nodeApiParam(self);
  }
  const onlineWithCli = sorted.find((n) => n.online && hasCli(n));
  if (onlineWithCli) return nodeApiParam(onlineWithCli);
  const cachedWithCli = sorted.find((n) => hasCli(n));
  if (cachedWithCli) return nodeApiParam(cachedWithCli);
  if (self && self.online) return nodeApiParam(self);
  const onlineAny = sorted.find((n) => n.online);
  if (onlineAny) return nodeApiParam(onlineAny);
  return nodeApiParam(sorted[0]);
}

/**
 * Backend auto-discovered accounts are named `"本机 Codex 登录"` on every node.
 * When displaying an account that belongs to another machine (e.g. Linux Hub viewed from Mac),
 * strip the misleading leading `"本机"` prefix so it never claims to be local to this Mac.
 */
export function cleanAccountLabel(label: string | undefined | null, isThisMachine: boolean): string {
  const raw = (label ?? "").trim();
  if (!raw || isThisMachine) return raw;
  const stripped = raw.replace(/^本机[\s·:：-]*/, "").trim();
  return stripped || raw;
}

export type DeviceAccountGroup = {
  /** `"local"` for Hub machine, otherwise the remote node id. */
  key: string;
  /** API param value (`""` for Hub machine, otherwise node id). */
  nodeId: string;
  name: string;
  role?: string;
  os: NodeOs;
  isThisMachine: boolean;
  isCentre: boolean;
  online: boolean;
  accounts: AccountQuota[];
};

function normalizedAccountNode(account: Pick<AccountQuota, "node">): string {
  const v = account.node?.trim();
  if (!v || v.toLowerCase() === "local" || v === "centre") return "";
  return v;
}

/**
 * Groups accounts by execution device (ordered device-first: 本机 → 中心 → online → offline)
 * instead of grouping by CLI vendor ("Codex: 本机, mac...").
 */
export function groupAccountsByDevice(
  accounts: readonly AccountQuota[],
  nodes: readonly RemoteNodeInfo[],
  conn?: ConnectionState | null,
): DeviceAccountGroup[] {
  const nodeByKey = new Map<string, RemoteNodeInfo>();
  for (const n of nodes) {
    nodeByKey.set(n.local ? "local" : n.id, n);
  }

  const buckets = new Map<string, AccountQuota[]>();
  for (const a of accounts) {
    const nid = normalizedAccountNode(a);
    const key = nid || "local";
    const list = buckets.get(key) ?? [];
    list.push(a);
    buckets.set(key, list);
  }

  const groups: DeviceAccountGroup[] = [];
  for (const [key, list] of buckets) {
    const node = nodeByKey.get(key);
    const isCentre = key === "local";
    const isThisMachine = node
      ? isThisMachineNode(node, conn)
      : isCentre
        ? !isRemoteHubMode(conn)
        : !!conn?.remote?.deviceId && conn.remote.deviceId === key;
    const sample = list[0];
    const name = node
      ? nodeDisplayName(node, conn)
      : isCentre
        ? isRemoteHubMode(conn)
          ? conn?.remote?.target.host || "远程中心"
          : conn?.defaultDeviceName?.trim() || "本机"
        : sample?.node_name?.trim() || key;
    const role =
      isThisMachine && isCentre
        ? "本机 · 中心"
        : isThisMachine
          ? "本机"
          : isCentre
            ? "中心"
            : undefined;
    const online = node ? node.online : (sample?.node_online ?? true);
    groups.push({
      key,
      nodeId: isCentre ? "" : key,
      name,
      role,
      os: normalizeOs(node?.os),
      isThisMachine,
      isCentre,
      online,
      accounts: list,
    });
  }

  const rank = (g: DeviceAccountGroup): number => {
    if (g.isThisMachine) return 0;
    if (g.isCentre) return 1;
    if (g.online) return 2;
    return 3;
  };

  return groups.sort((a, b) => {
    const rd = rank(a) - rank(b);
    if (rd !== 0) return rd;
    return a.name.localeCompare(b.name, "zh-CN");
  });
}

/** Only an unset selection can default to this computer's online execution node. */
export function homeRemoteNode(
  nodes: readonly RemoteNodeInfo[],
  selected: string | null,
  conn?: ConnectionState | null,
): RemoteNodeInfo | undefined {
  if (selected === "") return undefined;
  if (selected !== null) return nodes.find((n) => !n.local && (n.id === selected || n.name === selected));
  return nodes.find((n) => !n.local && n.online && isThisMachineNode(n, conn));
}
