#!/usr/bin/env bash
# Runs the UI's logic tests (`ui/src/**/*.test.ts`) on Node's own runner:
# esbuild bundles each test (TypeScript, imports) into a temporary folder and
# `node --test` runs them. No browser: the tests fake the microphone, the
# speech and the host SDK.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$root/ui"
[[ -d node_modules ]] || npm ci --silent
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
mapfile -t tests < <(find src -name '*.test.ts' | sort)
((${#tests[@]} > 0)) || { echo "no UI tests"; exit 0; }
node_modules/.bin/esbuild "${tests[@]}" --bundle --platform=node --format=esm \
  --define:__POM_PLUGIN_CODE__='"jarvis"' \
  --outdir="$out" --out-extension:.js=.mjs --log-level=warning
mapfile -t built < <(find "$out" -name "*.mjs" | sort)
node --test "${built[@]}"
