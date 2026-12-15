// OS-aware CLI install/upgrade action resolution for both local and remote execution nodes.
//
// Older Hubs (and remote node snapshots that omit `CliStatus` install fields) return
// `cli.described_by === "remote-node"` with `install_command: null`, `install_hint: null`,
// `can_upgrade: false`, and `docs: null`, even though `POST /v1/plugins/{name}/install?node=<id>`
// and `POST /v1/plugins/{name}/upgrade?node=<id>` already work on nodes with `plugin_ops`.
// This module resolves effective install/upgrade actions while preserving anything the Hub
// explicitly reported.

import type { CliInfo } from "@bindings/CliInfo";
import type { NodeOs } from "./nodeIdentity";

type BuiltinInstallSpec = {
  docs?: string;
  hint?: string;
  methods?: {
    os?: readonly ("windows" | "macos" | "linux")[];
    run: string[];
    upgrade?: string[];
  }[];
};

/** Mirrors `crates/plugins/agents/*.toml` `[install]` blocks for remote-node fallback display. */
const BUILTIN_INSTALL: Record<string, BuiltinInstallSpec> = {
  codex: {
    docs: "https://github.com/openai/codex",
    hint: "npm install -g @openai/codex",
    methods: [
      {
        run: ["npm", "install", "-g", "@openai/codex"],
        upgrade: ["npm", "install", "-g", "@openai/codex@latest"],
      },
    ],
  },
  claude: {
    docs: "https://docs.claude.com/en/docs/claude-code/setup",
    methods: [
      {
        os: ["windows"],
        run: ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://claude.ai/install.ps1 | iex"],
        upgrade: ["claude", "update"],
      },
      {
        os: ["macos", "linux"],
        run: ["bash", "-c", "curl -fsSL https://claude.ai/install.sh | bash"],
        upgrade: ["claude", "update"],
      },
    ],
  },
  codebuddy: {
    docs: "https://www.codebuddy.ai/",
    hint: "npm install -g @tencent-ai/codebuddy-code",
    methods: [
      {
        run: ["npm", "install", "-g", "@tencent-ai/codebuddy-code"],
        upgrade: ["npm", "install", "-g", "@tencent-ai/codebuddy-code@latest"],
      },
    ],
  },
  gemini: {
    docs: "https://github.com/google-gemini/gemini-cli",
    hint: "npm install -g @google/gemini-cli",
    methods: [
      {
        run: ["npm", "install", "-g", "@google/gemini-cli"],
        upgrade: ["npm", "install", "-g", "@google/gemini-cli@latest"],
      },
    ],
  },
  qoder: {
    docs: "https://docs.qoder.com/cli/quick-start",
    hint: "npm install -g @qoder-ai/qodercli",
    methods: [
      {
        os: ["windows"],
        run: ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://qoder.com/install.ps1 | iex"],
        upgrade: ["qodercli", "update"],
      },
      {
        os: ["macos", "linux"],
        run: ["bash", "-c", "curl -fsSL https://qoder.com/install | bash"],
        upgrade: ["qodercli", "update"],
      },
    ],
  },
  antigravity: {
    docs: "https://antigravity.google/docs/getting-started?tab=cli",
    hint: "irm https://antigravity.google/cli/install.ps1 | iex",
    methods: [
      {
        os: ["windows"],
        run: ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://antigravity.google/cli/install.ps1 | iex"],
        upgrade: ["agy", "update"],
      },
      {
        os: ["macos", "linux"],
        run: ["bash", "-c", "curl -fsSL https://antigravity.google/cli/install.sh | bash"],
        upgrade: ["agy", "update"],
      },
    ],
  },
  cursor: {
    docs: "https://cursor.com/docs/cli/installation",
    hint: "curl https://cursor.com/install -fsS | bash",
    methods: [
      {
        os: ["windows"],
        run: ["powershell", "-NoProfile", "-Command", "irm 'https://cursor.com/install?win32=true' | iex"],
      },
    ],
  },
  "qoder-cn": {
    docs: "https://docs.qoder.cn/cli/installation",
    hint: "irm https://static.qoder.com.cn/qoder-cli-cn/install.ps1 | iex",
  },
  with: {
    docs: "https://with.woa.com",
    hint: "install the With desktop app, which brings with-cli and signs it in",
  },
};

export type ResolvedCliActions = {
  installCommand?: string[];
  installHint?: string;
  canUpgrade: boolean;
  upgradeCommand?: string[];
  docs?: string;
  /** True when the remote node snapshot omitted command details so the exact argv is resolved on that node. */
  remoteFallback: boolean;
};

function argvLine(argv: readonly string[]): string {
  return argv.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(" ");
}

function methodForOs(spec: BuiltinInstallSpec | undefined, os: NodeOs) {
  if (!spec?.methods?.length) return undefined;
  return spec.methods.find((m) => !m.os?.length || (os ? m.os.includes(os) : false));
}

/**
 * Resolves effective install/upgrade/docs actions for a CLI row.
 * - Always prefers explicit fields returned by the Hub (`cli.install_command`, `cli.upgrade_command`, etc.).
 * - When a remote node snapshot (`described_by === "remote-node"`) omits install metadata,
 *   fills OS-aware fallback commands/hints so the Install & Upgrade buttons stay available.
 */
export function resolveCliActions(
  pluginName: string,
  cli: CliInfo,
  nodeOs: NodeOs,
  isRemoteNode: boolean,
): ResolvedCliActions {
  const isSparseRemote =
    isRemoteNode &&
    cli.described_by === "remote-node" &&
    !cli.install_command &&
    !cli.install_hint &&
    !cli.upgrade_command;

  if (!isSparseRemote) {
    return {
      installCommand: cli.install_command ?? undefined,
      installHint: cli.install_hint ?? undefined,
      canUpgrade: cli.can_upgrade,
      upgradeCommand: cli.upgrade_command ?? undefined,
      docs: cli.docs ?? undefined,
      remoteFallback: false,
    };
  }

  const spec = BUILTIN_INSTALL[pluginName];
  const method = methodForOs(spec, nodeOs);
  const installCommand = method?.run;
  const installHint = method ? argvLine(method.run) : spec?.hint;
  const upgradeCommand = method ? (method.upgrade ?? method.run) : undefined;
  const nonUpgradableSource = cli.source === "bundled" || cli.source === "config" || cli.source === "env";
  const canUpgrade = !nonUpgradableSource && !!upgradeCommand;

  return {
    installCommand,
    installHint,
    canUpgrade,
    upgradeCommand: canUpgrade ? upgradeCommand : undefined,
    docs: cli.docs ?? spec?.docs,
    remoteFallback: true,
  };
}

/** A node accepts jobs asynchronously. A timeout cannot prove success or failure. */
export function remoteCliResult(
  job: { action: string; beforeVersion?: string | null; deadline?: number },
  cli: CliInfo | undefined,
  now: number,
): { ok: true | null } | undefined {
  if (cli?.installed && (job.action === "install" ||
      (job.action === "upgrade" && job.beforeVersion && cli.version && cli.version !== job.beforeVersion))) {
    return { ok: true };
  }
  if (job.deadline !== undefined && now >= job.deadline) return { ok: null };
  return undefined;
}
