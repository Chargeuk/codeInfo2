#!/usr/bin/env bash
set -euo pipefail
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$repo_root"
if ! command -v node >/dev/null 2>&1; then
  echo 'Node.js is required. Install Node.js and the repository dependencies first.' >&2
  exit 1
fi
if [ ! -f node_modules/playwright/package.json ]; then
  echo 'Playwright is missing. Install the repository dependencies first.' >&2
  exit 1
fi
exec node browser/host-browser-server.mjs
