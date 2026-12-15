import assert from "node:assert/strict";
import { test } from "node:test";
import type { CliInfo } from "@bindings/CliInfo";
import { resolveCliActions } from "./cliInstall.ts";

function sparseRemoteCli(overrides: Partial<CliInfo> = {}): CliInfo {
  return {
    installed: false,
    probing: false,
    can_upgrade: false,
    described_by: "remote-node",
    below_minimum: false,
    unverified: false,
    self_checking: false,
    ...overrides,
  };
}

test("restores install and upgrade actions on remote macOS node when Hub snapshot omits them", () => {
  const codex = resolveCliActions("codex", sparseRemoteCli(), "macos", true);
  assert.deepEqual(codex.installCommand, ["npm", "install", "-g", "@openai/codex"]);
  assert.equal(codex.canUpgrade, true);
  assert.equal(codex.remoteFallback, true);
  assert.equal(codex.docs, "https://github.com/openai/codex");

  const claude = resolveCliActions("claude", sparseRemoteCli(), "macos", true);
  assert.deepEqual(claude.installCommand, ["bash", "-c", "curl -fsSL https://claude.ai/install.sh | bash"]);
  assert.deepEqual(claude.upgradeCommand, ["claude", "update"]);

  const claudeWin = resolveCliActions("claude", sparseRemoteCli(), "windows", true);
  assert.equal(claudeWin.installCommand?.[0], "powershell");

  const withCli = resolveCliActions("with", sparseRemoteCli(), "macos", true);
  assert.equal(withCli.installCommand, undefined);
  assert.match(withCli.installHint ?? "", /With desktop app/);
  assert.equal(withCli.canUpgrade, false);
});

test("preserves explicit Hub cli fields when present (local mode or upgraded Hub)", () => {
  const explicit = sparseRemoteCli({
    described_by: "built-in",
    install_command: ["custom", "install"],
    docs: "https://example.com",
  });
  const res = resolveCliActions("codex", explicit, "macos", false);
  assert.deepEqual(res.installCommand, ["custom", "install"]);
  assert.equal(res.docs, "https://example.com");
  assert.equal(res.remoteFallback, false);
});
