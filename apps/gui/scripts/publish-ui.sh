#!/usr/bin/env bash
# Called inside the project's build lock. Only the final two steps need a signing key.
set -euo pipefail
cd "$(dirname "$0")/.."
export CROSSAGENTS_UI_CHANNEL="${CROSSAGENTS_UI_CHANNEL:-preview}"
export CROSSAGENTS_UI_REVISION="${CROSSAGENTS_UI_REVISION:-$(node -p 'Date.now()')}"
unset VITE_MOCK
: "${CROSSAGENTS_UI_PUBKEY:?set the public key pinned by the desktop build}"
version=$(node -p 'require("./package.json").version')
prefix="ui-v1-$version-$CROSSAGENTS_UI_CHANNEL"
if [[ -z "${CROSSAGENTS_UI_DIR:-}" ]]; then
  if [[ $(uname) != Darwin ]]; then echo 'Set CROSSAGENTS_UI_DIR to the desktop UI directory' >&2; exit 1; fi
  export CROSSAGENTS_UI_DIR="$HOME/Library/Application Support/dev.crossagents.tauri-prototype/ui"
fi
npm run typecheck
npm test
node --test scripts/ui-release.test.mjs
npm exec -- vite build --mode tauri --outDir dist-tauri
node scripts/ui-release.mjs release
node scripts/ui-release.mjs verify
if [[ "${1:-}" == --github ]]; then
  tag="ui-$CROSSAGENTS_UI_CHANNEL-$version"
  repo="cake0606/CrossAgents"
  if ! gh release view "$tag" --repo "$repo" >/dev/null; then
    gh release create "$tag" --repo "$repo" --target "$(git rev-parse HEAD)" --prerelease --latest=false --title "UI $CROSSAGENTS_UI_CHANNEL $version" --notes "Signed UI packages for compatible CrossAgents desktop builds."
  fi
  gh release upload "$tag" --repo "$repo" --clobber "$CROSSAGENTS_UI_DIR/$prefix.bin"
  gh release upload "$tag" --repo "$repo" --clobber "$CROSSAGENTS_UI_DIR/$prefix.rev"
fi
