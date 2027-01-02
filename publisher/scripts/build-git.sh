#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

node_include="${NODE_INCLUDE_DIR:-$(node -p 'require("node:path").resolve(process.execPath, "../../include/node")')}"
if [[ ! -f "$node_include/node_api.h" ]]; then
  echo "Node-API headers are required. Set NODE_INCLUDE_DIR to the directory containing node_api.h." >&2
  exit 1
fi
if ! pkg-config --atleast-version=1.7 libgit2; then
  echo "libgit2 development files (1.7 or newer) and pkg-config are required." >&2
  exit 1
fi
read -r -a git_flags <<< "$(pkg-config --cflags --libs libgit2)"
link_flags=(-shared)
if [[ "$(uname -s)" == Darwin ]]; then
  link_flags=(-bundle -undefined dynamic_lookup)
fi
mkdir -p dist/git
output="$(mktemp dist/git/native.XXXXXX)"
trap 'rm -f "$output"' EXIT
"${CC:-cc}" -std=c11 -O2 -fPIC -Wall -Wextra -Werror "${link_flags[@]}" \
  -I "$node_include" native/git.c "${git_flags[@]}" -o "$output"
mv -f "$output" dist/git/native.node
