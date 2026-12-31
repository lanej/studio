<h1><img src="docs/brand/producer-lockup-midnight.svg" alt="Producer" width="405"></h1>

Producer schedules approved work, supervises workers and reviewers, and shows each attempt in a terminal dashboard. You can guide an attended worker as it runs. Unattended workers record blockers for you to resolve.

Run `producer` to open the [Indie](../indie/) conversation with its usual models, tools, and local planning. Beads tracks task readiness and claims, the worktree manager allocates checkouts, and Publisher handles pull requests and merges.

The [Producer brand sheet](docs/brand/README.md) includes the clapperboard, wordmark, and dashboard glyph.

## Start

Producer uses Bun 1.4.5 or newer and a prepared Indie 0.1.1 installation or checkout. Binding keeps the Indie UI, Pi host, themes, and patched dependencies on the same revision.

```sh
git clone https://github.com/lanej/studio.git ~/src/studio
cd ~/src/studio/producer
bun run link:indie
mkdir -p ~/.local/bin
ln -s "$PWD/scripts/producer" ~/.local/bin/producer
producer
```

If you develop against an Indie checkout, pass its absolute path to `bun run link:indie -- /path/to/studio/indie` after installing Indie's pinned dependencies. An ordinary Indie install can run without Producer. With managed work enabled, Indie discovers `producer` on PATH and requests scheduling after handoff.

- `producer` or `producer lead` opens the Indie conversation.
- `producer status` opens the dashboard over the local control socket. Redirected output prints a summary. `--json` includes scheduler state, pending submissions, and a bounded snapshot of recent attempts. The snapshot reports how many retained attempts it omitted. Use the API’s `ListAttempts` to inspect older attempts.
- `producer start` requests a detached supervisor. Relative `STUDIO_CONFIG` and `STUDIO_STATE_DIR` paths resolve from the directory where you run the command. Check `producer status --json` to confirm that it owns scheduling.
- `producer stop` stops admission. Existing task hosts settle under their retained ownership.
- `producer skill` prints workflow and recovery guidance.

## Execution control socket

Run `producer api start` to start the private execution API. `producer start` and `producer stop` control scheduling through that socket. The API stays reachable when scheduling stops, so status, inspection, and enqueueing remain available. Use `producer api serve` for foreground supervision or `producer api stop` to stop the API independently.

Execution commands connect to `$STUDIO_STATE_DIR/producer-api/control.sock` by default. Set `--socket PATH` on a command or `STUDIO_PRODUCER_SOCKET` for a set of cooperating processes. Keep the socket directory private and owned by the current user. Access to the socket authorizes execution requests for configured projects.

```sh
producer api start
producer enqueue job task.json --project PROJECT_ID --request-id JOB_REQUEST_ID
producer enqueue graph graph.json --project PROJECT_ID --request-id GRAPH_REQUEST_ID
producer enqueue status SUBMISSION_ID
producer start
producer status --json
```

A job file describes one task with `key`, `title`, `description`, and `acceptance`. A graph file is `{"title":"Release work","draft":{"summary":"Deliver the release","tasks":[...]}}`. Each task can name dependencies by key in `blockedBy`. Both enter the same Beads-backed scheduler. Enqueueing returns a durable receipt for acceptance, confirmed enqueueing, failure, or uncertainty. Reuse the original request ID and input when retrying. After a definite pre-creation failure, Indie can renew the approval timestamp for the same reviewed plan. An enqueued receipt confirms task creation. Execution phases are available separately through the status API.

Execution API requests are limited to 1 MiB. Indie measures the encoded graph and retained specification before sending. If they exceed the limit, the plan stays editable so the operator can shorten and review it again.

### Run the job smoke test

With Indie, Producer, Stagehand’s `worktree`, Beads, and Dolt installed, run this from `indie/` after installing its pinned dependencies:

```sh
bun run test:producer-job-smoke -- --bd "$(command -v bd)" --dolt "$(command -v dolt)"
```

The smoke test uses the Producer and Indie launchers on `PATH`. To test the Indie checkout, run `bun scripts/prepare-delegation.mjs` first and pass `--indie ./scripts/indie`. The test starts a disposable Beads database and Producer socket, submits and replays one job, checks the committed marker and closed bead, and compares status from both CLIs. A scripted loopback model supplies the worker and reviewer responses.

After the mocked run passes, add `--live` for a provider-backed acceptance run:

```sh
bun run test:producer-job-smoke -- --bd "$(command -v bd)" --dolt "$(command -v dolt)" --live
```

Live mode reads the model profile from the normal Studio config or `STUDIO_CONFIG` and uses the existing Pi model configuration and authentication. Configure and authenticate the profile's roles before running it. Pi may refresh its shared credential in place. The configured worker and reviewer receive the synthetic marker task and may incur provider usage. The test uses its own project, Beads database, socket, and scheduler state.

## Indie integration

Producer owns Beads connections, credentials, and task operations, including the read-only native workspace reader. Indie sends its approved plan revision and task requests over the private control socket. Both components use the existing Studio configuration and retained SQLite format, so existing task IDs, claims, and attempts carry forward. Install compatible versions and restart the control API after upgrading. A running Producer process holds a shared lock on its installed Indie package. Stop the control API and supervisor and let active task hosts settle before upgrading Indie. The runtime and dashboard sources were extracted from the [Studio source at the split](https://github.com/lanej/studio/tree/a948cf614dcb98da598d6a8d2a5f527ab0a3ea27/execution).

Run `bun run check:build` and `bun run check:ui` after binding Indie. The UI check exercises the Indie composer and the standalone Producer dashboard.

## Project guidance

To preview or enforce repository instructions for managed work, configure [pinned project guidance](../indie/RUNTIME.md#pinned-project-guidance) on the enrolled project. It is disabled by default. Scheduled workers, retained interactive workers and their independent reviewers use the same approved commit. Producer resolves each role's paths and skills separately. A skill can supply engineering criteria but cannot grant tools, change ownership or replace verification.

## Review a GitHub PR

Create a private control directory and run Producer's review service. Publisher uses the matching socket path to submit the PR URL and recover the findings. Reviews use Indie's configured reviewer model and Pi authentication. The service accepts accessible open GitHub PRs, whether public or private, draft or ready for review. It uses the existing GitHub CLI authentication to read the exact GitHub snapshots it resolves. Private diffs and snapshot tool results are sent to the configured reviewer model provider. It retains review requests and results in a SQLite file beside the socket.

```sh
install -d -m 700 ~/.local/state/producer/review
producer review serve --socket ~/.local/state/producer/review/control.sock
```

Add `--guidelines OWNER/REPO=PATH` to read a repository's committed review guidance on the PR target side. Omit the option to use the built-in guidance. The reviewer receives read-only snapshot tools and sends the structured result to Publisher. If the service exits during an active review, after restart its review ID reports an interruption and a new request can retry it.

Add `--project-guidance OWNER/REPO` to opt a repository into scoped instructions and installed Source Code skills. This works alongside `--guidelines`. Producer takes the paths from the merge-base diff and the instructions from the PR target commit. The review result identifies that target in the guidance version. The private review database stores delivery receipts in `review_guidance` keyed by review ID. PR reviews never import workstation skills.
