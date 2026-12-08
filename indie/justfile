set positional-arguments

_default:
    @just --list

install:
    bun run install:local

configure:
    bun run configure

quality-tools:
    bun run quality:tools

check:
    bun run check
    bun run test:pi-native

test:
    bun run test

typecheck:
    bun run typecheck

lint:
    bun run lint

format +files:
    bun run format -- "$@"

test-pi-native:
    bun run test:pi-native

test-standalone *args:
    bun run test:standalone "$@"
