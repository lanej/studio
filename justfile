_default:
    @just --list

# Install the collection from a fresh checkout.
install: _install-preflight install-publisher install-indie install-producer install-stagehand

_install-preflight:
    @test -z "$(git status --porcelain)" || { printf '%s\n' 'Commit local changes before installing the collection.' >&2; exit 1; }
    @for tool in bun gh go; do command -v "$tool" >/dev/null || { printf 'Install %s before installing Studio.\n' "$tool" >&2; exit 1; }; done

# Install Indie with its bundled Copydesk runtime.
install-indie:
    cd indie && bun run install:local

# Bind Producer to the installed Indie package and link its command.
install-producer:
    #!/bin/sh
    set -eu
    prefix=$(cd indie && CDPATH='' cd -- "${STUDIO_PREFIX:-$HOME/.local}" && pwd -P)
    launcher="$prefix/bin/producer"
    source="$PWD/producer/scripts/producer"
    if [ -e "$launcher" ] || [ -L "$launcher" ]; then
        if [ ! -L "$launcher" ] || [ "$(readlink "$launcher")" != "$source" ]; then
            printf 'Preserving existing Producer launcher at %s\n' "$launcher" >&2
            exit 1
        fi
    fi
    cd producer
    bun run link:indie -- "$prefix/lib/indie"
    bun run check:build
    bun -e '
      const { lstatSync, readlinkSync, symlinkSync } = require("node:fs");
      const [source, launcher] = Bun.argv.slice(1);
      const prior = lstatSync(launcher, { throwIfNoEntry: false });
      if (!prior) symlinkSync(source, launcher);
      else if (!prior.isSymbolicLink() || readlinkSync(launcher) !== source)
        throw new Error(`Preserving existing Producer launcher at ${launcher}`);
    ' "$source" "$launcher"

# Install the Publisher CLI and service definition.
install-publisher:
    cd publisher && bun install --frozen-lockfile --ignore-scripts && bun scripts/install-local.ts --no-start

# Build and install the native Stagehand executable.
install-stagehand:
    #!/bin/sh
    set -eu
    stage=$(mktemp -d "${TMPDIR:-/tmp}/studio-stagehand.XXXXXX")
    trap 'rm -rf "$stage"' EXIT
    trap 'exit 1' HUP INT TERM
    binary=$(GOOS="$(go env GOHOSTOS)" GOARCH="$(go env GOHOSTARCH)" sh stagehand/scripts/build-release.sh "$stage")
    STAGEHAND_INSTALL_BINARY="$binary" sh stagehand/scripts/install-stagehand "$(cat stagehand/VERSION)"

# Build and install the optional OneSheet CLI under the Studio prefix.
install-one-sheet:
    cargo install --locked --path one-sheet --root "${STUDIO_PREFIX:-$HOME/.local}"
