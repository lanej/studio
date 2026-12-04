# Mixed shell search output

The screenshots show Studio's production search renderer, installed Pi terminal host, and Sage Midnight theme at 128 and 60 columns. The exact reported compound command is replayed, not executed. A real tool-result hook captured the workflow's two run-language hints, and the workflow file was deleted before replay.

Each capture passes eleven cell-level assertions: command and option ink, quoted paths, ordinary version output, directory listing, and search prefixes. The adjacent audit files record observed colors and cell positions. The manifest identifies the launcher and hashes the complete local capture artifacts.

Local capture uses the fixture's explicit `--renderer-only` mode because this environment rejects Unix-domain sockets needed by Studio's activation listener. CI runs the default fixture through `scripts/studio lead` and publishes the complete PNG, terminal-grid, ANSI, and audit artifact.

```sh
bun run test:search-native -- --renderer-only --output .aot/search-output
```
