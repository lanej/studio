<h1><img src="docs/brand/producer-lockup-midnight.svg" alt="Producer" width="405"></h1>

Producer schedules approved work, supervises workers and reviewers, and shows each attempt in a terminal dashboard. You can guide an attended worker as it runs. Unattended workers record blockers for you to resolve.

Run `producer` to open the [Studio](https://github.com/lanej/studio) conversation with its usual models, tools, and local planning. Beads tracks task readiness and claims, the worktree manager allocates checkouts, and Publisher handles pull requests and merges.

The [Producer brand sheet](docs/brand/README.md) includes the clapperboard, wordmark, and dashboard glyph.

## Start

Producer uses Bun 1.4.5 or newer and a prepared Studio 0.1.1 installation or checkout. Binding keeps the Studio UI, Pi host, themes, and patched dependencies on the same revision.

```sh
git clone https://github.com/lanej/producer.git ~/src/producer
cd ~/src/producer
bun run link:studio
mkdir -p ~/.local/bin
ln -s "$PWD/scripts/producer" ~/.local/bin/producer
producer
```

If you develop against a Studio checkout, pass its absolute path to `bun run link:studio -- /path/to/studio` after installing Studio's pinned dependencies. An ordinary Studio install can run without Producer. With managed work enabled, Studio discovers `producer` on PATH and requests scheduling after handoff.

- `producer` or `producer lead` opens the Studio conversation.
- `producer status` opens the dashboard directly. Redirected output prints a summary. `--json` prints the retained snapshot for scripts.
- `producer start` requests a detached supervisor. Relative `STUDIO_CONFIG` and `STUDIO_STATE_DIR` paths resolve from the directory where you run the command. Check `producer status --json` to confirm that it owns scheduling.
- `producer stop` stops admission. Existing task hosts settle under their retained ownership.
- `producer skill` prints workflow and recovery guidance.

## Studio compatibility

Producer's implementation lives in this repository. The current integration shares Studio's configuration, retained SQLite schema, task and handoff contracts, and Pi host. This preserves existing attempts and the supervisor fence across the repository split. Use compatible Studio and Producer versions when resuming managed work. A running Producer process holds a shared lock on its installed Studio package. Stop the supervisor and let active task hosts settle before upgrading Studio. The runtime and dashboard sources were extracted from the [Studio source at the split](https://github.com/lanej/studio/tree/a948cf614dcb98da598d6a8d2a5f527ab0a3ea27/execution).

Run `bun run check:build` and `bun run check:ui` after binding Studio. The UI check exercises the Studio composer and the standalone Producer dashboard.
