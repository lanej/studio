#!/usr/bin/env bash
set -euo pipefail

site=$(cd "$(dirname "$0")/.." && pwd -P)
root=$(dirname "$site")
revision=$(tr -d '\n' < "$site/.wirelit-version")
[[ "$revision" =~ ^[0-9a-f]{40}$ ]] || { echo 'Wirelit requires a full commit SHA.' >&2; exit 1; }

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
wirelit="$scratch/wirelit"
git init --quiet "$wirelit"
git -C "$wirelit" fetch --quiet --depth 1 https://github.com/lanej/wirelit.git "$revision"
git -C "$wirelit" checkout --quiet --detach FETCH_HEAD
test "$(git -C "$wirelit" rev-parse HEAD)" = "$revision"
(
  cd "$wirelit"
  npm ci --ignore-scripts --no-audit --no-fund
  npm run build
)

buf="$site/node_modules/.bin/buf"
source_version=$(git -C "$root" rev-parse HEAD)
mkdir -p "$site/public"
cp "$root/indie/docs/brand/studio-mark-midnight.svg" "$site/public/favicon.svg"
generate() {
  local component=$1 title=$2 directory=$3
  local descriptor="$scratch/$component.binpb" config="$scratch/$component.json"
  (cd "$root/$directory" && "$buf" build --as-file-descriptor-set -o "$descriptor")
  node --input-type=module - "$descriptor" "$site" "$component" "$title" "$config" "$source_version" <<'JS'
import { writeFileSync } from 'node:fs';

const [schema, site, component, title, config, sourceVersion] = process.argv.slice(2);
writeFileSync(config, JSON.stringify({
  schema,
  out: `${site}/src/content/docs/reference/${component}`,
  mount: `/reference/${component}/`,
  title,
  sourceVersion,
  protocolGuide: '/local-apis/',
  transportNote: 'Use this RPC path on the service’s private Unix socket.',
}));
JS
  node "$wirelit/dist/cli.js" generate --config "$config"
}

generate producer 'Producer API' producer/proto
generate publisher 'Publisher API' publisher
generate copydesk 'Copydesk API' copydesk
