#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
bun scripts/generate-message-docs.ts --check
python3 scripts/check-protobuf.py all
bun run build
"${SOURCE_CODE_TYPESCRIPT_BUN:-bun}" scripts/check-typescript.mjs
shellcheck bin/publisher scripts/generate.sh scripts/check.sh scripts/build.sh scripts/build-git.sh
