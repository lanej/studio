#!/usr/bin/env bash
# Mount the supplied evidence and Studio release. The judge, Git history and earlier runs stay outside.
set -euo pipefail
install -d -m 700 "$STUDIO_STATE_DIR/.pi/agent"
install -m 600 "$STUDIO_EVAL_MODELS" "$STUDIO_STATE_DIR/.pi/agent/models.json"
printf '%s\n' '{"compaction":{"reserveTokens":4096,"keepRecentTokens":4096}}' > "$STUDIO_STATE_DIR/.pi/agent/settings.json"
cp "$STUDIO_CONFIG" "$STUDIO_STATE_DIR/studio-config.json"
bun_path=$(realpath "$(command -v bun)")
exec docker run --rm --init --network host --read-only --cap-drop ALL \
  --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
  --mount "type=bind,src=$bun_path,dst=/usr/local/bin/bun,readonly" \
  --mount "type=bind,src=$STUDIO_EVAL_CHECKOUT,dst=/opt/studio,readonly" \
  --tmpfs /opt/studio/acceptance:ro --tmpfs /opt/studio/.git:ro --tmpfs /tmp:rw,mode=1777 \
  --mount "type=bind,src=$STUDIO_STATE_DIR,dst=/home/pi" \
  --mount "type=bind,src=$PWD,dst=/evidence,readonly" \
  -e HOME=/home/pi -e LANG=C.UTF-8 -e NO_PROXY=127.0.0.1,localhost \
  -e PI_CODING_AGENT_DIR=/home/pi/.pi/agent -e PI_OFFLINE=1 \
  -e STUDIO_STATE_DIR=/home/pi/studio-state -e STUDIO_CONFIG=/home/pi/studio-config.json \
  --workdir /evidence studio-eval-tools timeout --kill-after=5 1200 /opt/studio/scripts/studio "$@"
