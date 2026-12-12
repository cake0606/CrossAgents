// Execution nodes: the centre hub machine plus any connected (or known offline) remote nodes.
// Shared across Sidebar, Home composer, Session header, and Devices page.

import { useCallback, useState, useSyncExternalStore } from "react";
import type { RemoteNodeInfo } from "@bindings/RemoteNodeInfo";
import { api } from "./api";
import { useHubData, usePlugins } from "./hub";
import { useConnectionState } from "./lib/useConnection";
import { CENTRE_MACHINE } from "./lib/sidebarTree";

export type NodeOs = "windows" | "macos" | "linux" | undefined;

export function normalizeNodeOs(os?: string | null): NodeOs {
  const v = os?.trim().toLowerCase();
  if (v === "windows") return "windows";
  if (v === "macos" || v === "darwin") return "macos";
  if (v === "linux") return "linux";
  return undefined;
}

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
 * - If the centre hub has installed CLIs, default to centre (`""`).
 * - Otherwise (headless cloud hub), pick the first online remote node with installed CLIs,
 *   then the first offline node with cached installed CLIs, then the first online remote node.
 */
export function pickDefaultCatalogNode(nodes: readonly RemoteNodeInfo[]): string {
  const local = nodes.find((n) => n.local);
  if (local && (local.plugins ?? []).some((p) => p.installed)) return "";
  const onlineWithCli = nodes.find((n) => !n.local && n.online && (n.plugins ?? []).some((p) => p.installed));
  if (onlineWithCli) return onlineWithCli.id;
  const cachedWithCli = nodes.find((n) => !n.local && (n.plugins ?? []).some((p) => p.installed));
  if (cachedWithCli) return cachedWithCli.id;
  const onlineRemote = nodes.find((n) => !n.local && n.online);
  if (onlineRemote) return onlineRemote.id;
  return "";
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
 * Auto-selects the best node with installed CLIs on first visit (skipping headless cloud hubs).
 */
export function useSettingsNode(storageKey: string) {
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
  const list = nodes.data ?? [];
  const validStored =
    stored !== null &&
    (stored === "" || list.some((n) => !n.local && (n.id === stored || n.name === stored)));
  const resolved = validStored
    ? stored === ""
      ? ""
      : (list.find((n) => !n.local && (n.id === stored || n.name === stored))?.id ?? "")
    : pickDefaultCatalogNode(list);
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
    list,
    targetNodeId: resolved,
    setTargetNodeId,
    activeNode,
    isRemote: !!resolved,
    isOnline: activeNode ? activeNode.online : true,
  };
}

// ---- Selected target node for new chats on Home ("" = centre machine) -------------------

const NODE_STORAGE = "crossagents.node";
const nodeListeners = new Set<() => void>();
let selectedNode = (() => {
  try {
    return localStorage.getItem(NODE_STORAGE) ?? "";
  } catch {
    return "";
  }
})();

export function selectNode(nodeId: string) {
  const next = isRemoteNodeId(nodeId) ? nodeId.trim() : "";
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
