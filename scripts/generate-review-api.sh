#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd -P)
buf="$root/publisher/node_modules/@bufbuild/buf/bin/buf"
generator="$root/publisher/node_modules/.bin/protoc-gen-es"
staging=$(mktemp -d "${TMPDIR:-/tmp}/studio-review-api.XXXXXX")
trap 'rm -rf "$staging"' EXIT

if [[ ! -f "$buf" || ! -x "$generator" ]]; then
  printf '%s\n' 'Install the pinned Publisher dependencies before generating the review API.' >&2
  exit 1
fi
if [[ $# -gt 1 || ( $# -eq 1 && "$1" != '--check' ) ]]; then
  printf '%s\n' 'Usage: bash scripts/generate-review-api.sh [--check]' >&2
  exit 2
fi

cd "$root/producer/proto"
bun "$buf" format --diff --exit-code .
bun "$buf" lint . --config '{"version":"v2","lint":{"use":["STANDARD"]}}'
bun "$buf" generate . --template "{\"version\":\"v2\",\"plugins\":[{\"local\":\"$generator\",\"out\":\"$staging\",\"opt\":[\"target=ts\",\"import_extension=js\"]}]}"
write_binding() {
  local name=$1
  local source_file="$staging/$name"
  shift
  sed '${/^$/d;}' "$staging/producer/v1/$name" > "$source_file"
  for target in "$@"; do
    if [[ ${mode} == '--check' ]]; then
      diff -u "$root/$target" "$source_file"
    else
      mkdir -p "$(dirname "$root/$target")"
      cp "$source_file" "$root/$target"
    fi
  done
}
mode=${1:-}
write_binding review_pb.ts producer/review-api/review_pb.ts publisher/src/gen/producer/v1/review_pb.ts
write_binding execution_pb.ts producer/execution-api/execution_pb.ts indie/generated/producer/execution_pb.ts

cd "$root/publisher"
bun "$buf" generate \
  --type octomanager.v2.SchedulerService.GetServerInfo \
  --type octomanager.v2.SchedulerService.GetTrackedPullRequest \
  --type octomanager.v2.SchedulerService.GetAction \
  --type octomanager.v2.SchedulerService.RegisterAgent \
  --type octomanager.v2.SchedulerService.ListAgentMessages \
  --type octomanager.v2.SchedulerService.AcknowledgeMessage \
  --type octomanager.v2.PublicationRequest \
  --type octomanager.v2.PublicationReceipt \
  --template "{\"version\":\"v2\",\"plugins\":[{\"local\":\"$generator\",\"out\":\"$staging\",\"opt\":[\"target=ts\",\"import_extension=js\"]}]}"
for path in "$staging"/octomanager/v2/*_pb.ts; do
  target="$root/indie/generated/publisher/${path##*/}"
  if [[ $mode == '--check' ]]; then
    sed '${/^$/d;}' "$path" | diff -u "$target" -
  else
    mkdir -p "$(dirname "$target")"
    sed '${/^$/d;}' "$path" > "$target"
  fi
done
