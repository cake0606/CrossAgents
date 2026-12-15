// Execution nodes: the centre hub machine plus any connected (or known offline) remote nodes.
// Shared across Sidebar, Home composer, Session header, and Devices page.

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { RemoteNodeInfo } from "@bindings/RemoteNodeInfo";
import type { ConnectionState } from "./bridge";
import { api } from "./api";
import { useHubData, usePlugins } from "./hub";
import { useConnectionState } from "./lib/useConnection";
import {
  cleanAccountLabel,
  groupAccountsByDevice,
  isCentreNode,
  isRemoteHubMode,
  isThisMachineNode,
  nodeApiParam,
  nodeDisplayName,
  nodeFullLabel,
  nodeRoleBadge,
  normalizeOs,
  pickBestNode,
  sortNodesDeviceFirst,
  type DeviceAccountGroup,
  type NodeOs,
} from "./lib/nodeIdentity";
import { CENTRE_MACHINE } from "./lib/sidebarTree";

export {
  cleanAccountLabel,
  groupAccountsByDevice,
  isCentreNode,
  isRemoteHubMode,
  isThisMachineNode,
  nodeApiParam,
  nodeDisplayName,
  nodeFullLabel,
  nodeRoleBadge,
  pickBestNode,
  sortNodesDeviceFirst,
  type DeviceAccountGroup,
  type NodeOs,
};

export const normalizeNodeOs = normalizeOs;

export function isRemoteNodeId(node?: string | null): node is string {
  const v = node?.trim();
  return !!v && v.toLowerCase() !== "local" && v !== CENTRE_MACHINE;
}

export function agentMachineKey(agent: { node?: string | null }): string {
  return isRemoteNodeId(agent.node) ? agent.node.trim() : CENTRE_MACHINE;
}

/** Normalized owning node id (`""` = centre hub machine, otherwise the remote node id). */
export function accountNodeId(account: { node?: string | null }): string {
  return isRemoteNodeId(account.node) ? account.node.trim() : "";
}

/** Whether a node supports a given capability (centre hub supports all capabilities). */
export function nodeHasCapability(node: RemoteNodeInfo | undefined, capability: string): boolean {
  if (!node) return false;
  if (node.local) return true;
  return (node.capabilities ?? []).includes(capability);
}

/**
 * Picks the best default node for Settings → Models / CLIs:
 * - In remote mode, prefers THIS machine ("本机") over the remote Hub server.
 * - Otherwise picks the first node (in device-first order) with installed CLIs.
 */
export function pickDefaultCatalogNode(
  nodes: readonly RemoteNodeInfo[],
  conn?: ConnectionState | null,
  options?: { preferSelfEvenIfEmpty?: boolean },
): string {
  return pickBestNode(nodes, conn, options);
}

export function useNodes() {
  return useHubData(
    () => api.listNodes().then((r) => r.nodes),
    [],
    (e) => e.type === "node.changed" || e.type === "device.created" || e.type === "device.revoked",
  );
}

/**
 * Plugins & models for `nodeId` (empty / `"local"` / `CENTRE_MACHINE` uses the shared hub cache;
 * a remote node loads `GET /v1/plugins?node=<id>` and refreshes on `node.changed` / `plugin.changed`).
 */
export function useNodePlugins(nodeId?: string | null) {
  const remoteId = isRemoteNodeId(nodeId) ? nodeId.trim() : "";
  const local = usePlugins();
  const remote = useHubData(
    () => (remoteId ? api.listPlugins(remoteId).then((r) => r.plugins) : Promise.resolve([])),
    [remoteId],
    (e) => e.type === "node.changed" || e.type === "plugin.changed" || e.type === "device.revoked",
    () => !!remoteId,
  );
  return remoteId ? { ...remote, ensure: remote.reload } : local;
}

/**
 * Per-Hub persisted node selector for Settings pages (Models / Vendor CLIs).
 * Orders devices device-first (本机 → 中心 → online → offline) and defaults to THIS machine.
 */
export function useSettingsNode(
  storageKey: string,
  options?: { preferSelfEvenIfEmpty?: boolean },
) {
  const nodes = useNodes();
  const connection = useConnectionState();
  const hubKey =
    connection?.mode === "remote"
      ? connection.remote?.target.host || connection.remote?.deviceId || "remote"
      : "local";
  const fullKey = `${storageKey}:${hubKey}`;
  const [stored, setStored] = useState<string | null>(() => {
    try {
      return localStorage.getItem(fullKey);
    } catch {
      return null;
    }
  });
  useEffect(() => {
    try {
      setStored(localStorage.getItem(fullKey));
    } catch {
      setStored(null);
    }
  }, [fullKey]);
  const list = sortNodesDeviceFirst(nodes.data ?? [], connection);
  const validStored =
    stored !== null &&
    (stored === "" || list.some((n) => !n.local && (n.id === stored || n.name === stored)));
  const resolved = validStored
    ? stored === ""
      ? ""
      : (list.find((n) => !n.local && (n.id === stored || n.name === stored))?.id ?? "")
    : pickDefaultCatalogNode(list, connection, options);
  const setTargetNodeId = useCallback(
    (next: string) => {
      const normalized = isRemoteNodeId(next) ? next.trim() : "";
      setStored(normalized);
      try {
        localStorage.setItem(fullKey, normalized);
      } catch {
        // Ignore storage errors.
      }
    },
    [fullKey],
  );
  const activeNode = resolved
    ? list.find((n) => !n.local && n.id === resolved)
    : list.find((n) => n.local);
  return {
    nodes,
    connection,
    list,
    targetNodeId: resolved,
    setTargetNodeId,
    activeNode,
    /** Whether the selected node is a remote execution node (not the Hub server). */
    isRemote: !!resolved,
    /** Whether the selected node is THIS computer (e.g. Mac when connected to a Linux Hub). */
    isThisMachine: isThisMachineNode(activeNode, connection),
    /** Whether the selected node is the Hub server. */
    isCentre: isCentreNode(activeNode),
    activeName: nodeDisplayName(activeNode, connection),
    activeRole: nodeRoleBadge(activeNode, connection),
    isOnline: activeNode ? activeNode.online : true,
  };
}

// ---- Selected target node for new chats on Home ("" = centre machine) -------------------

const NODE_STORAGE = "crossagents.node";
const nodeListeners = new Set<() => void>();
let selectedNodeExplicit = (() => {
  try {
    return localStorage.getItem(NODE_STORAGE) !== null;
  } catch {
    return false;
  }
})();
let selectedNode = (() => {
  try {
    return localStorage.getItem(NODE_STORAGE) ?? "";
  } catch {
    return "";
  }
})();

export function hasExplicitSelectedNode(): boolean {
  return selectedNodeExplicit;
}

export function selectNode(nodeId: string) {
  const next = isRemoteNodeId(nodeId) ? nodeId.trim() : "";
  selectedNodeExplicit = true;
  if (selectedNode === next) return;
  selectedNode = next;
  try {
    localStorage.setItem(NODE_STORAGE, next);
  } catch {
    // Ignore storage failures.
  }
  nodeListeners.forEach((l) => l());
}

export function useSelectedNode(): string {
  return useSyncExternalStore(
    (l) => {
      nodeListeners.add(l);
      return () => nodeListeners.delete(l);
    },
    () => selectedNode,
  );
}
