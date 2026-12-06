#!/usr/bin/env bash
# The model sees the evidence and the Studio host. The grader and prior runs stay outside.
set -euo pipefail
install -d -m 700 "$STUDIO_STATE_DIR/.pi/agent"
install -m 600 "$STUDIO_EVAL_MODELS" "$STUDIO_STATE_DIR/.pi/agent/models.json"
cp "$STUDIO_CONFIG" "$STUDIO_STATE_DIR/studio-config.json"
bun_path=$(realpath "$(command -v bun)")
exec sudo -n bwrap --die-with-parent --unshare-pid --unshare-ipc --unshare-uts \
  --uid "$(id -u)" --gid "$(id -g)" --cap-drop ALL --clearenv \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/sbin /sbin \
  --symlink usr/lib /lib --symlink usr/lib64 /lib64 --dev /dev --proc /proc \
  --perms 1777 --tmpfs /tmp --dir /runtime --ro-bind "$bun_path" /runtime/bun \
  --dir /opt --ro-bind "$STUDIO_EVAL_CHECKOUT" /opt/studio \
  --tmpfs /opt/studio/acceptance --tmpfs /opt/studio/.git \
  --dir /home --bind "$STUDIO_STATE_DIR" /home/pi --bind "$PWD" /evidence \
  --setenv HOME /home/pi --setenv PATH /runtime:/usr/bin:/bin \
  --setenv LANG C.UTF-8 --setenv NO_PROXY 127.0.0.1,localhost \
  --setenv PI_CODING_AGENT_DIR /home/pi/.pi/agent --setenv PI_OFFLINE 1 \
  --setenv STUDIO_STATE_DIR /home/pi/studio-state --setenv STUDIO_CONFIG /home/pi/studio-config.json \
  --chdir /evidence -- /opt/studio/scripts/studio "$@"
