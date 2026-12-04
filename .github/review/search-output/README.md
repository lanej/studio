# Mixed shell search output

The screenshots show Studio's production search renderer, installed Pi terminal host, and Sage Midnight theme at 128 and 60 columns. The exact reported compound command is replayed, not executed. A real tool-result hook captured the workflow's two run-language hints, and the workflow file was deleted before replay.

Each capture passes thirteen cell-level assertions: command and option ink, quoted paths, ordinary version output, directory listing, both search filenames, and their line-number separators. Search filenames use the dedicated `searchPath` role, lavender `#C4B2D9`, matching the dotfiles ripgrep path treatment. Colons and line numbers use muted ink; source syntax retains its existing colors. The adjacent audit files record each filename occurrence separately with its observed colors and cell positions. The manifest identifies the launcher and hashes the complete local capture artifacts.

Local capture uses the fixture's explicit `--renderer-only` mode because this environment rejects Unix-domain sockets needed by Studio's activation listener. CI runs the default fixture through `scripts/studio lead` and publishes the complete PNG, terminal-grid, ANSI, and audit artifact.

```sh
bun run test:search-native -- --renderer-only --output .aot/search-output
```
