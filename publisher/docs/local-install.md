# Local installation and Codex integration

Publisher takes over GitHub check and review monitoring after a PR is enrolled. Agents can finish their local work and move on; completed checks and new or edited review summaries, inline comments, and conversation comments return through the durable inbox. A notification requests triage and reporting; it does not grant repair or merge authority.

## Install on macOS or Linux

Use an environment-provided Bun meeting `package.json` `engines.bun` (currently 1.4.4 or later), the repository dependencies, GitHub CLI with an existing login. Commit reviewed source changes before installing:

```sh
bun scripts/install-local.ts --codex
~/.local/bin/publisher dashboard
```

The installer builds a revision-specific release under `~/.local/share/publisher/releases/`, installs production dependencies with lifecycle scripts disabled, and points the stable launcher at `current`. The installer checks Bun on `PATH` before changing the installation, and the launcher and service use the environment's Bun. The service retains the installation-time `PATH`, including the shared Bun directory, and uses absolute release paths, so it does not depend on a source checkout, shell startup files, or the caller's working directory. Publisher does not install or copy Bun. Newer qualifying runtime versions are accepted; startup checks the minimum again. If the runtime's directory changes, reinstall Publisher to refresh the service environment. Fresh installs use `~/.local/state/publisher`. Set `PUBLISHER_STATE` to select a directory explicitly. Existing installs keep using their previous directory when the canonical path is absent. `OCTO_MANAGER_STATE` remains a compatibility alias. If two distinct state directories exist, set `PUBLISHER_STATE` or pass `--state` to select the intended coordinator. Do not run a manual coordinator against the same state while starting the service. `--stage-only` publishes the immutable release and its version 1 artifact receipt while preserving the selected launcher, configuration, service definition, and existing owner. `--no-start` promotes consumers only after a compatible native checkpoint or authoritative owner absence, then leaves service activation to the controlled handover.

Each successful coordinator start emits a JSON readiness record retaining `ready` and `state`, with UTC `at`, process `pid`, actual `runtime` name/version and `release` identity. Installed release identity comes from metadata beside the running executable; missing, invalid or unreadable metadata produces an explicit unavailable status rather than using the caller's checkout revision.

The user LaunchAgent `com.lanej.publisher` starts at login and restarts the coordinator if it exits. Its definition is `~/Library/LaunchAgents/com.lanej.publisher.plist`; logs are in the state directory's `coordinator.log`. The installer preserves prior launcher and changed configuration under `install-backups/<revision>/` in that state directory. Installation is not a transaction across all these files; inspect errors and backups before retrying a failed installation.

```sh
launchctl print gui/$(id -u)/com.lanej.publisher
launchctl kickstart -k gui/$(id -u)/com.lanej.publisher
```

Linux uses a systemd user unit at the selected configuration home’s `systemd/user/publisher.service`. If no user manager is available, installation completes with `started: false` and a safely quoted foreground command that preserves HOME, PATH, state, configuration and Codex home. An available manager’s configuration or startup failure remains an error. Linux service logs are available through `journalctl --user -u publisher.service`. `--home DIR` supports a separate installation root; normal configuration overrides `XDG_CONFIG_HOME` and `CODEX_HOME` remain supported.

## Upgrade from Octo Manager

Use the same installation home, configuration home and state override when upgrading. The installer promotes the Publisher release through the existing service slot and ownership checks. It keeps the original release root and configuration, the durable coordinator database and inbox, and the standalone publication journal. The installed `octo-manager` launcher forwards old scripts and frozen receipt commands to `publisher`. Already configured Codex hooks can keep using that launcher, so the upgrade does not register a second hook for the same event and state.

The installer recognizes the managed shared-Bun and native AOT launchers. If it reports an unrecognized legacy launcher, preserve the original and reconcile any Codex hook that invokes it before retrying with `--codex`. This can apply to older installations that used a private Bun runtime and to custom wrappers.

The managed checkpoint preserves merge entries waiting for owner action, checks, or dependencies. An active or unconfirmed merge operation still blocks retirement. Blocked issues with no active assignment can survive the checkpoint. Unconfirmed issue comments and follow-ups remain in the database and are looked up by their original receipt marker after restart. Publisher retains the uncertain outcome if the lookup comes back empty.

Pending notifications with no prior admission and durable queue digests can survive the same checkpoint. Publisher checks the receiver’s queue and receipt history after startup. If an attempted digest revision is missing from the queue, Publisher holds it until it finds that revision’s receipt or confirms its withdrawal, even if the receiver had confirmed admission or acknowledged an older revision.

| Surface | Upgrade mapping |
| --- | --- |
| CLI and native build | `publisher`, `bin/publisher` and `build/publisher` are canonical. |
| Environment | The existing `OCTO_MANAGER_*` and native build variables keep their meanings. |
| Files and databases | Keep the `octo-manager` directories under config, state and the installation root. The repository policy stays in `publisher.toml` and PR contracts stay in `.publisher/`. |
| Service | An existing `com.lanej.octo-manager` LaunchAgent or `octo-manager.service` unit keeps its identity during upgrades. That preserves its service drop-ins and coordinator lock. If both definitions exist, reconcile ownership before installing. |
| Wire and GitHub identity | Preserve the `octomanager.v2` protocol and the existing GitHub repository URL during the CLI upgrade. |

### Move a tracked repository to a new GitHub name

Record the numeric repository ID from GitHub before changing its name. Stop enrollment and settle pending publication, merge, and repair operations for the repository before the cutover. Stop the coordinator through its managed lifecycle and take a consistent backup of the state directory. After GitHub reports the new name, migrate the tracked URLs before restarting the coordinator:

```sh
publisher pr migrate-repository OWNER/OLD_NAME OWNER/NEW_NAME --repository-id GITHUB_ID --json
```

The command requires both names to resolve to the recorded GitHub ID and current name. It updates tracked URLs atomically under the coordinator lock. Ownership, observations, receipts, and historical links stay associated with the same tracked PR. The old URLs of already enrolled PRs resolve to those same records, subject to the current owner checks. New enrollment and checkout binding require the current name. A collision between enrolled URLs, an affected managed issue, or work with a pending merge or repair effect aborts the migration. Keep the old GitHub name reserved for redirects and update local Git remotes and installation sources to the current name. Reconcile outstanding standalone publication receipts before moving the repository, using their original receipt IDs. Start a release with migration support against the migrated state.

## Native AOT installation

Pass `--native --aot-bun /absolute/path/to/verified/bun` to build and install the coordinator and its workers as a native executable. Native compilation uses the explicitly selected experimental compiler; ordinary installation continues to use the stable environment Bun. A native request fails if that compiler is missing or incompatible and never falls back to interpreted JavaScript. See the [native build guide](native-build.md) for the compiler pin, verification, runtime requirements, and private acceptance command.

Native releases use `<revision>-native-aot` directories, separate from interpreted releases of the same revision. Their launcher and service execute `build/publisher` directly; `release.json` records the format and compiler source revision, reported version, and executable SHA-256. The artifact identity binds the kernel-mapped executable, metadata and shipped resources. Existing activation checkpoints, owner verification and graceful retirement apply to both formats.

## GitHub traffic history

The GitHub tab groups Publisher’s REST attempts, GraphQL attempts, and cache reuses into hourly buckets. It shows the latest 24 buckets by default, including the current partial hour. Use `publisher dashboard --github-hours 6` to select 1–168 buckets. Changing the display window does not change GitHub polling or quota forecasts.

Hourly counters retain up to 168 UTC-aligned hours in memory, independently of the rolling minute samples and GitHub quota resets. History begins when the coordinator starts and resets when it restarts; time before startup is not reported as zero traffic. Startup and current hours are labeled partial, without extrapolating their counts. Bucket timestamps use the configured presentation timezone, including `TZ`; numeric offsets distinguish repeated local hours during DST transitions.

![Hourly traffic across midnight using synthetic counts, with a six-bucket window](images/github-hourly.png)

![The hourly traffic view at 80 columns](images/github-hourly-narrow.png)

## Activate native Codex hooks

`--codex` appends three command-hook groups to `CODEX_HOME/hooks.json` without reordering or replacing existing hooks. It defaults an absent local endpoint delivery mode to `queue`, preserving an explicitly selected delivery mode. It changes neither MCP configuration nor Codex trust settings.

Codex requires review and trust of new hook definitions through its supported `/hooks` flow before they execute. Review the three Publisher commands pointing at the installed launcher; see the [Codex hook documentation](https://learn.chatgpt.com/docs/hooks). Installation alone does not establish hook activation. Existing running sessions may need to reload their hooks or resume after approval.

| Event | Behavior |
| --- | --- |
| SessionStart | Register the current session and recover applicable unread notifications. |
| UserPromptSubmit | Record receipt of an exact incoming Publisher message and recover applicable unread notifications. |
| PostToolUse | After successful native `attach_artifact` of a GitHub pull request, queue enrollment under the calling session. |

PR attachment is the initial automatic enrollment path for the Codex desktop app. A plain CLI session or a PR that is never attached still needs explicit `publisher pr track --url URL --thread-id THREAD_ID`. Arbitrary shell output and GitHub URLs in prose do not trigger enrollment. Subagent hooks use Codex's parent session ID, preserving parent ownership.

## Delivery and recovery

PR attachment writes a bounded, private file intake before contacting GitHub. The coordinator drains it asynchronously; downtime preserves the handoff. Repeated attachments coalesce. An existing different owner is retained and the requesting session sees an enrollment warning. Later accepted enrollment clears that warning while retaining its archived evidence.

The existing coordinator owns GitHub polling, check watches, durable notifications, and native app-server queue delivery. Hooks only enroll sessions, queue PR intake, and acknowledge receipt. Hook recovery skips notices with a direct delivery in progress. For queue-managed sessions it is available after a queue inspection failure before any admission attempt. For other notices it filters applicability before pagination, returns at most three notifications within a bounded context, and records their receipts only after writing the hook output successfully. A receipt means the host accepted notification context, not that the model processed it or accepted or resolved the associated action. If output or receipt fails, the notification can be replayed. Large notifications remain unread and include a retrieval hint rather than being silently truncated and acknowledged.

Session setup supplies standing evidence-handling rules once. Recovery retains the original action and immutable evidence identifiers without repeating those rules in every message. Full-body matching prevents a delivery marker copied into an altered prompt from acknowledging the original notification. Hooks are advisory and do not block ordinary agent work if the coordinator is unavailable.

Hook diagnostic logging defaults to errors only: failures append a private JSON record to `codex-hook-errors.jsonl` in the selected state directory and also write it to stderr; successful hooks produce no diagnostics. Set `OCTO_MANAGER_HOOK_LOG_LEVEL=off` in the hook process environment to disable diagnostic logging, or `error` to select the default explicitly. Disabling diagnostics preserves advisory warnings and unread-message recovery. Records include the time, error level, hook event and session when available, failing phase, exception message and stack, error code and bounded cause chain. Raw prompts and tool payloads are excluded; malformed JSON records a fixed parse error because parser messages can include input excerpts. If the log cannot be written, stderr retains the original failure and the logging error. A logging failure does not acknowledge unread notifications.

Useful recovery commands are in the [tracking guide](tracking.md). Existing inbox and action records remain compatible; the API adds optional registration, full-body receipt validation, and applicable-only listing without a database migration.

Queue endpoints now use [agent digests](agent-digests.md): superseded pending revisions are withdrawn before replacement, with uncertain effects retained for reconciliation. The existing hook also recognizes exact digest bodies; installation does not enable hooks or require PR submissions.

Native release paths are scoped by platform and architecture. Existing releases remain untouched; metadata prevents incompatible reuse. Use `--stage-only` to prepare a release without changing global consumers. The explicit `--no-start` option promotes the CLI, configuration, and service definition after the native compatibility and checkpoint guard, leaves activation pending, and returns the equivalent foreground command. Incompatible or unknown active owners return incomplete activation with exit code 3 before consumer promotion. Hooks are shared across platforms, and their native trust/host-execution step remains separate from JSON installation.

Startup upgrades cached retirement state before polling: settled merged PRs are archived with history and receipts retained, while incomplete checks keep draining. Explicitly disabled PRs stay disabled. See [polling and auto-merge](polling-and-auto-merge.md) for schema-14 upgrade behavior.
