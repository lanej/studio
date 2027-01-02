<h1><img src="docs/brand/stagehand-lockup-midnight.svg" alt="Stagehand" width="446"></h1>

Stagehand manages fresh Git worktrees with global inventory, optional count/disk budgets, task protection, and guarded pruning. There is no reusable checkout pool.

`stagehand` is a standalone Go executable for macOS and Linux, on ARM64 and x86_64. Installed machines do not need Python or Go. Git is required. Cleanup also uses the OS's Bash, `lsof`, and standard Unix utilities. Codex session reporting and archive cleanup require `sqlite3`.

[Stagehand brand sheet and assets](docs/brand/README.md)

## Install

To install from a checked-out Studio collection tag, pass the tag and Stagehand's component version.

```sh
STUDIO_RELEASE_TAG=$(git describe --tags --exact-match --match 'studio-v*') \
  sh stagehand/scripts/install-stagehand "$(cat stagehand/VERSION)"
```

For a source checkout, build and install its matching executable:

```sh
package_dir=$(mktemp -d)
binary=$(sh stagehand/scripts/build-release.sh "$package_dir")
STAGEHAND_INSTALL_BINARY="$binary" sh stagehand/scripts/install-stagehand "$(cat stagehand/VERSION)"
stagehand --version
```

The installer places the executable at `~/.local/bin/stagehand`, verifies its checksum and version, and records an ownership receipt. Upgrades replace the previous managed alias and retire the old executable when its receipt verifies ownership. Repeated installations reuse a verified binary. If you generated Git hooks with the previous executable, regenerate the included fragment with `stagehand hooks --file PATH`. Existing unmanaged executables, symlinks, modified binaries, and destinations changed during downloading are retained with an error. For an offline package, set `STAGEHAND_INSTALL_BINARY=/absolute/path/to/stagehand-PLATFORM-ARCH`; keep its adjacent `.sha256` file.

## A task from creation to cleanup

```sh
# From an existing repository; the default .worktrees/ destination must be ignored.
stagehand start feature/example
# Work in the printed checkout and commit your changes.
stagehand finish             # From any directory inside the checkout.
```

From outside the checkout, use `stagehand finish PATH` with its root. If your shell was inside the removed checkout, change back to an existing directory. Use `prune` separately for garbage collection.

Creation defaults to local `HEAD` and never fetches or resets an existing branch. The default path is `<primary>/.worktrees/<agent>-<8-hex>`, for example `.worktrees/codex-a3f92c1e/`, even when called from a linked checkout. `--agent` accepts a lowercase letter/digit followed by up to 47 lowercase letters, digits or hyphens. The full random 128-bit allocation ID remains the durable identity. Generated path or branch collisions retry up to 16 identities without reusing existing work.

Agent and owner defaults come from the calling environment:

| Agent | Identity signals | Owner ID when available |
| --- | --- | --- |
| `codex` | Nonempty `CODEX_THREAD_ID` or `CODEX_SESSION_ID` | `CODEX_THREAD_ID`, falling back to `CODEX_SESSION_ID` |
| `claude` | Nonempty `CLAUDE_CODE_SESSION_ID` or `CLAUDECODE=1` | `CLAUDE_CODE_SESSION_ID` |
| `pi` | Nonempty `PI_SESSION_ID` or `PI_CODING_AGENT=true` | `PI_SESSION_ID` |
| `gemini` | `GEMINI_CLI=1` | None inferred |
| `opencode` | Nonempty `OPENCODE_SESSION_ID` or `OPENCODE=1` | `OPENCODE_SESSION_ID` |
| Custom client | Nonempty `AI_AGENT` or `WORKTREE_AGENT` | Optional `WORKTREE_OWNER_ID` paired with `WORKTREE_AGENT` |

The native signals follow the [Claude environment reference](https://code.claude.com/docs/en/env-vars), [Pi environment reference](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/environment-variables.md), [Gemini shell implementation](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/services/shellExecutionService.ts), and [OpenCode shell implementation](https://github.com/anomalyco/opencode/blob/dev/packages/core/src/tool/plugin/shell.ts). Older clients may expose only a marker; no owner ID is invented in that case. Configuration paths, model names, and provider credentials are not identity signals.

Explicit flags override environment defaults, including `--owner-id ''` to omit the owner. `WORKTREE_AGENT` selects a client before automatic detection, and its optional paired `WORKTREE_OWNER_ID` overrides that client's native owner ID. `--agent` selects only the chosen client's owner; it never borrows another client's session ID. Without identity signals the default is `manual` with no owner ID. If inherited native variables identify multiple clients, `create` rejects the ambiguity before mutation; select `--agent` or `WORKTREE_AGENT` explicitly. `AI_AGENT` is a fallback only when no native signals are present, since clients may inherit it or include version information in its value. All inferred and explicit agent slugs undergo the same validation.

No task name is required: omit `--branch` to generate `worktree/<agent>-<8-hex>`, or supply a descriptive fresh branch explicitly. Renaming the branch later preserves the checkout directory and registration identity. `--owner-id` records the full launcher/agent identity when known; native session IDs may be linked by the launcher after startup. Task JSON and status show agent and owner identities. Status distinguishes `observed_branch` and `observed_path` from the original record. For a tracked Codex owner, `owner_status` reports `unarchived`, `archived`, `not_found` in the local database, or `unavailable` when the database cannot be inspected. `untracked` means there is no supported owner lookup. An unarchived chat may be idle. A missing row can reflect deletion or an owner ID that was never in the local database. Older records without agent metadata remain readable.

Use `--base REF`, `--path PATH`, and `--repo PATH` to choose the source or destination. An explicit path is required for bare repositories. Default destinations must be ignored and cannot redirect through symlinks; there is no temporary-directory fallback. Explicit `--path` remains available for deliberate alternate locations, excluding Git's administrative directories. Agent launchers use the default placement. An existing directory is never reused.

Finish checks the active registration and owner before using the same guarded removal as prune. Launchers that supplied an owner at allocation must set the matching `WORKTREE_AGENT` and `WORKTREE_OWNER_ID` when finishing. No task ID is accepted. Recent and unmerged commits on a named branch are safe to keep. Git removes ignored files with the checkout, including ignored local configuration such as `.env`. Tracked edits, non-ignored untracked files, other locks, active processes and unfinished Git operations block removal. Only the invoking parent's working directory is exempt when finishing from inside. The manager verifies removal from Git and disk, records `removed` and leaves branches intact. Legacy `finished` records remain readable.

If a hook fails after Git has created a checkout, creation can return nonzero with an active task and an existing path. If the result cannot be confirmed, the task remains uncertain and protects its associated repository until reconciled. Inspect the returned result and Git state before retrying. Do not assume that an error rolled back Git.

## Discover and track existing worktrees

```sh
stagehand status --json
```

Global status and admission with global limits automatically discover repositories under `~/src` and `~/.files`. Discovery stops at each repository, skips dependency and build directories, and uses Git to find linked worktrees outside the scan roots. Git events and `stagehand policy refresh` register repositories elsewhere.

Repository discovery and worktree inventory use go-git. Stagehand reads Git’s registration metadata for checkout paths, locks, and missing paths. Discovery reports unconfirmed repository ownership, conditional repository config includes, and unsupported metadata as unavailable before making changes. Native Git still runs checkout operations that deliver lifecycle hooks.

Discovery archives eligible Git registrations for missing linked checkouts. It also archives repository registry records when the common Git directory and every recorded checkout are confirmed absent beneath a scanned ancestor or in the system temporary directory. Global status reports archive paths and discovery warnings. Existing checkout files, branches, locks, and ambiguous registrations are preserved.

To observe future Git events, generate a separate configuration fragment:

```sh
worktree hooks --file ~/.config/stagehand/hooks.gitconfig
```

Include that fragment from your own Git configuration. `stagehand hooks` without `--file` prints the configuration. The command does not edit your main Git configuration, change `core.hooksPath`, or replace existing repository hook files.

Configured hooks require Git 2.54 or later. Dedicated `pre-worktree` and `post-worktree` events require the [patched Git runtime](https://github.com/lanej/dotfiles/releases/tag/git-worktree-hooks-2.56.0.1); those hooks observe add/move/remove/prune, including `--no-checkout`, and deliver admission vetoes. Stock Git offers checkout observation. For older Git using default repository hooks, `stagehand policy install` preserves existing originals through compatibility dispatchers; configured hooks managers can invoke `stagehand policy observe EVENT ...` themselves. Existing `stagehand policy hook` dispatchers chain saved originals; `observe` does not.

## Optional limits

```sh
stagehand limits --max-worktrees 4 --max-bytes 8GiB
stagehand limits --global --max-bytes 40GiB
stagehand limits --max-worktrees off
```

Budgets are disabled by default and cover linked checkouts, excluding primary checkouts and shared Git objects. Local budgets retain the `worktree.limit` and `worktree.maxBytes` Git settings. Global budgets cover every registered repository. A missing checkout still counts until its Git registration is removed. Allocated disk accounting includes ignored build outputs, skips symlinks, and deduplicates hardlinks; shared copy-on-write extents can conservatively overstate physical usage.

When a positive count or disk limit is full, `create` and `start` run one synchronous prune and retry admission once. A local limit restricts cleanup to the requested repository. A full global limit allows cleanup across registered repositories. The pass removes all eligible worktrees in scope under the usual [prune](#full-cleanup-behavior) rules, including the minimum HEAD age. Git removes ignored files with each checkout. Stagehand protects the calling directory, source checkout and requested destination. It never forces removal to make room.

If protected checkouts still fill the budget, the command returns `budget_full` without creating a branch. A zero limit or an unevaluable budget blocks creation without triggering a prune. Policy preflight and external Git hooks still enforce limits without this retry. Concurrent creation, checkout size and subsequent builds can exceed a budget because checks do not reserve space.

## Configuration

Run `stagehand config` to see the selected file, effective settings and commands to change them. Inspection is read-only. Use `stagehand config --json` in scripts.

Help and settings use Charmed’s Headland colors in a terminal. Set `NO_COLOR` for plain text. Pipes, `TERM=dumb`, and JSON output omit terminal styling.

![Stagehand showing archive cleanup enabled, zero grace period and commands to change the settings](docs/screenshots/config.png)

```sh
stagehand config --archive-cleanup on --grace-period 24h
stagehand status                    # Check the owner ID and owner status
stagehand prune --all               # Preview eligible worktrees
```

Use `stagehand config --archive-cleanup off` to keep archived tasks protected. Changing the switch preserves the grace period and recovery owners. The switch also controls an installed macOS archive listener. The configuration command itself never prunes a checkout or installs a listener.

Stagehand checks `STAGEHAND_CONFIG`, then `WORKTREE_CONFIG`, then `stagehand/config.json` and the legacy `worktree-manager/config.json` under `${XDG_CONFIG_HOME:-~/.config}`. Edits update the selected file. With no override or existing file, the first edit creates `stagehand/config.json`. Stagehand refuses to replace linked files or overwrite settings it cannot parse. Run `stagehand config --help` for all options.

## Full cleanup behavior

`stagehand prune` retains the existing dotfiles cleanup capabilities. It previews by default. `--apply` or `-y` explicitly applies, and only candidates from that invocation's preview can be removed. Every candidate is checked again immediately before removal. Branches are preserved.

On a terminal, discovery counts candidate paths and marks missing directories in yellow. Ordinary and registered `--all` previews list pending worktrees before task and checkout metadata preflight, and stream each checkout's metadata completion with its available HEAD age, followed by retention reasons and disk usage as eligibility checks complete. The final report retains its usual ordering. On narrow terminals the repository progress line remains available. The final table is sorted by disk usage. Set `NO_COLOR` to disable color. JSON and nonterminal consumers receive the final report without transient rows.

Prune previews share task and session lookups across discovered or registered repositories and use up to eight workers across independent repository and checkout metadata probes. Registered `--all` scans report in registry order and reuse unchanged inventory files. A targeted `--worktree` preview limits checkout probes to its selected path. Apply still rechecks candidates under lock.

Stagehand skips missing registered directories and reports a single count. Use `--json` to see their Git directory paths in `missing_repositories`. Permission failures, damaged repositories and failed removal rechecks still report errors.

The default retains primary checkouts, active/uncertain tasks, native locks, active processes, dirty/unmerged work, unfinished Git operations, unresolved index conflicts, hidden index flags, and recent HEAD commits. The age threshold defaults to 24 hours of **HEAD commit age**, not checkout creation time or last task activity. Default base selection uses each repository's local `origin/HEAD`, then local `main` or `master`; no implicit fetch occurs. Treehouse pool paths remain reserved while the tools coexist.

Use `--worktree PATH` for one checkout, a positional root to discover repositories beneath it, or `--all` for the known registry. `--integrated` accepts identical file trees only when a named branch retains the original HEAD. `--min-size`, `--refresh`, and `--conflict-files` control filtering and reporting. Display sizes are cached for 15 minutes. The `SIZE AGE` column and JSON `size_age` field show whether each estimate was reused. Both `--refresh` and minimum-size admission use fresh measurements. Cleanup eligibility is checked on every run. Reports include retained reasons, conflict details, allocated sizes, cache freshness, and optional Codex session matches. Missing activity inspection retains candidates; unavailable Codex metadata is labeled rather than treated as evidence of inactivity.

Git removes ignored files with the checkout. The legacy `--accept-ignored` option has no effect. `--accept-dirty`, `--accept-unmerged`, and `--accept-recent` relax only their respective checks. `--force` bypasses retention policy for all selected linked worktrees, including task and archive protection, Git locks, activity, dirty files, unmerged or detached commits, unfinished Git operations, reserved pool slots and unavailable optional evidence. Bulk and targeted force have identical semantics. The default 24-hour minimum HEAD commit age (or `WORKTREE_CLEANUP_AGE_HOURS` / `-a HOURS`) still applies to both existing checkouts and stale registrations, including a fresh check under the apply lock. Unknown HEAD ages are retained for positive thresholds; use `-a 0` to explicitly bypass age in force mode. `--accept-recent` does not override a positive threshold when combined with `--force`. Preview remains the default; `--apply` discards local files and may discard otherwise unreferenced Git objects. Primary checkouts, separately registered nested checkouts, changed registration identities and explicit selection filters remain outside the removal scope. Native Git execution failures are reported, not silently skipped. Named branches remain intact; known managed task records are finished only after receipt of a successful removal.

`--wip-push` preserves dirty or unmerged work on a new recovery branch, pushes the exact snapshot, verifies the remote ref, and rechecks the checkout before removal. Ignored files are excluded from the snapshot and disappear with the checkout. This mode excludes force/dirty/unmerged acceptance flags and allows `--accept-recent`. Recovery destinations are disabled unless explicitly approved. Use `stagehand config --recovery-owners owner-a,owner-b` to replace the entire GitHub allowlist or `stagehand config --recovery-owners none` to clear it. Stagehand checks effective push URLs and rewrites against the approved owners. Failed or uncertain publication or verification retains the checkout and any already-created recovery branch.

When a linked checkout is already gone, prune can remove its stale Git registration. The preview labels this `remove-registration` and reports zero checkout bytes. In normal mode Git must mark the registration prunable, the checkout's parent must still be available, and a surviving branch, remote-tracking ref, or tag must retain HEAD. Force instead requires only an exact linked registration and confirmed absent checkout, even when its parent is absent. Locks, active tasks, reserved pool slots, staged changes, in-progress Git operations, and unknown state keep the registration. From a surviving checkout of the same repository, use `--worktree PATH` to select one missing checkout. Apply rechecks the exact path and HEAD, then moves only its Git administrative directory into `worktree-policy/archived-worktree-registrations` under the common Git directory. The mutation log includes the archive path. The archive contains the administrative files, including the clean index. To recover the registration, verify its original slot is unused and move the archived directory back under `worktrees/` in the same common Git directory. With `--all`, prune also previews missing temporary repository registrations. Apply moves those records to `archived-registrations` next to the active registry, where they can be restored. The record and all of its recorded checkout paths must be absent beneath the system temporary directory. Missing durable repositories and inaccessible paths remain available for explicit reconciliation.

Run `stagehand prune --help` for the complete inherited cleanup contract. The first release embeds the existing Bash cleanup mechanism; Go provides task protection, orchestration, JSON reporting and confirmed removal receipts. No Python runs in the installed cleanup path.

## JSON, storage and integration

All public data commands support `--json` with a `schema_version: 1`, `command`, and `result` envelope. Exact numeric values are decimal strings. Filesystem-byte surrogate escapes remain intact. Failures before a result use an `error` envelope with `code`, `outcome`, and `message`; stderr carries diagnostics. A nonzero exit with a result can describe a confirmed checkout plus a hook failure or an incomplete report.

`start` and `finish` use compact results by default. Detected agents receive JSON automatically for these commands, `create` and `status`. Compact output includes the path, branch, state, agent, optional owner and any error. Use `--verbose` for the full registration record. The lower-level `create` command retains full results for manual callers.

Use `stagehand status --owner-id ID` to look up a prior allocation by its recorded owner. This checks matching task records against Git without reconciling the global repository registry or measuring disk use. A complete empty result means the manager has no task record for that owner. An incomplete result exits nonzero and retains any task observations and errors. A creation that has yet to settle or a checkout with conflicting registration evidence remains incomplete.

Prune rows retain their preview `action` and reason; `outcome` distinguishes `not_attempted`, `retained`, `removed`, and `unknown`. `removed` requires a successful native removal receipt and reconciliation confirming that registration and directory are gone. Apply output includes mutation logs and diagnostics. Task reports distinguish recorded and observed paths and do not infer completion from absent processes or missing directories.

The original canonical common-Git-directory identities and JSON files under `$XDG_STATE_HOME/git-worktree-policy` remain compatible, including arbitrary-size limits. New tasks live under `$XDG_STATE_HOME/worktree-manager/tasks`; a token in each owned Git registration prevents association with a replacement registration. The default state root is `~/.local/state`. `stagehand policy` retains the old policy command interface and JSON output.

Octo Manager can consume task IDs and JSON through the CLI in a future adapter. This release does not change its job model or private repair repositories, migrate Treehouse leases, or change agent defaults.

## Development

Stagehand uses the `backfill` adoption policy. Use Cobra for commands and flags and [Charmed](https://github.com/lanej/charmed) for terminal output. Migrate existing commands within the agreed scope and preserve their script interfaces. Prune still delegates option parsing to the embedded cleanup engine.

The authored `source-code.toml` selects beta assurance for this tool, with strict Go checks and Codex project guidance. `.source-code.json` records the policy and `.agents/skills/source-code-lifecycle/references/stages.json` selects the native Go/shell command plan. Check runners and copied guidance are project-owned adaptations; review source-code setup or upgrade proposals before applying them, since upstream templates can introduce different dependencies. CI checks the explicit PR head.

The tracked configuration, guidance, and native checks travel with manager-created checkouts through Git. A repository using a local/shadow profile must explicitly run `source-code setup --repo CHECKOUT` there; allocation does not copy ignored profiles or execute project setup commands.

Development and CI use the Go version in `go.mod`, Bash, Git, and the native Unix test tools; Python is not required. Runtime binaries are built with `CGO_ENABLED=0`; the committed Go race checks additionally need a C compiler.

```sh
scripts/check-source-code.sh go
scripts/test.sh
scripts/build-release.sh /tmp/worktree-packages
WORKTREE_PACKAGE_BINARY=/tmp/worktree-packages/worktree-PLATFORM-ARCH scripts/test.sh -run TestNativeInstallation
```

Use `python3 scripts/benchmark-prune.py BEFORE_BINARY AFTER_BINARY` to compare warm-cache preview latency on an isolated 22-worktree fixture. It first asserts identical JSON removal decisions and then interleaves wall-clock samples. Results vary by repository, host and session metadata.

The strict gate checks formatting, module tidiness, all configured linters (including integration-tagged code), uncached race tests, and reachable vulnerabilities. `scripts/test.sh` runs the Go acceptance suites against a release-version executable, covering installation, lifecycle, policy, hooks, cleanup, size caching, and WIP recovery. Set `WORKTREE_HOOKS_GIT=/path/to/patched/bin/git` to include actual lifecycle-hook acceptance; its absence produces an explicit skip. Optional `sqlite3` adds session-metadata checks. The native workflow tests macOS/Linux on ARM64/x86_64, uses the existing pinned patched-Git release, and does not recompile Git. Release only artifacts from the identified source commit after applicable checks; retain published versions unchanged.

Tracking and cleanup were initially extracted from [lanej/dotfiles](https://github.com/lanej/dotfiles/tree/17cd6d522a139449f59c0f7a0e4c012054022124), preserving the existing policy and cleanup detectors.

## Agent-aware pruning

`stagehand prune` uses the existing opt-in `archive_cleanup` settings for protected Codex worktrees. It uses the exact recorded owner thread and the archive grace period, and shows the archive time on eligible rows. Use the existing `--worktree PATH` option to preview or apply to a single checkout. Ordinary merge, age, file, process, pool and Git lock rules still apply. When removal succeeds, Worktree finishes only the removed task. A dry run keeps its task and Git lock intact.

If the local Codex App Server is available under `${CODEX_HOME:-~/.codex}/app-server-control/`, prune checks the exact thread by ID and requires positive archival evidence with an idle or unloaded runtime. An active or unconfirmed thread keeps protection. The App Server has no archive timestamp, so SQLite supplies the time and detects stored threads sharing the checkout. If the socket is absent, prune uses SQLite; a failed or incompatible server lookup keeps the checkout. Worktree uses the [Zealbase Go client](https://github.com/Zealbase/codex-app-server-go/tree/c3195187679cc04654b7097e975f7b4110b73874) for the Unix socket and JSON-RPC. The exact-ID request follows the generated Codex 0.177.3 schema.

## Archived Codex tasks

Run `stagehand config --archive-cleanup on` to enable the archive check. Standalone Stagehand keeps it off when `archive_cleanup.enabled` is absent. If a preview retains a managed task, its terminal reason distinguishes confirmed running, unarchived or idle owners, archived-but-protected owners, missing owner IDs, and unavailable activity metadata where observable. Last thread activity is separate from HEAD age. Use `--task-stale-hours HOURS` (default 24, or `WORKTREE_TASK_STALE_HOURS`) to label old unarchived owners stale without treating the label as removal authorization. The legacy JSON reason `active task` remains stable, with optional `task_protection` detail. An old or idle unarchived session can resume and is not a completion signal; archive the exact owner or explicitly finish the task rather than expiring it based on HEAD age. The session title in the preview comes from a path match. Cleanup requires the recorded `owner_id` to match an archived Codex thread exactly. A launcher ID can show `not_found` even when a thread from that directory was archived.

The default grace period of `0` adds no wait after archival. The separate HEAD age check still applies. Use `stagehand config --grace-period 7d` to wait a week from the later of archival and last thread activity. Missing timestamps, unavailable SQLite metadata, an unarchived owner, or an unarchived thread working inside the checkout retain protection. Stagehand reads the newest numeric `state_*.sqlite` database in `${CODEX_HOME:-~/.codex}` without modifying it. Unsupported schemas retain worktrees.

```sh
stagehand prune --all --json                      # Preview cleanup across registered repositories
stagehand prune --worktree PATH --apply --json    # Recheck and prune a single checkout
```

### Automatic Codex archive cleanup on macOS

Run `stagehand install-codex-hook` from the installed binary to register a user LaunchAgent. Use `stagehand install-codex-hook --print` to inspect the definition. Archive actions must reach the local Codex App Server that the listener connects to. Use `codex app-server daemon start` if that server is not already running. The listener responds to `thread/archived` and `thread/unarchived`. A connection reconciles saved archive state once to recover events missed while offline. The listener uses one-shot timers for the configured grace period. Archive cleanup still requires `archive_cleanup.enabled`.

At the scheduled time, Stagehand runs ordinary targeted prune for the exact owner’s registered checkout. For hook-triggered cleanup, prune requires both saved archive state and a live App Server confirmation that the exact owner is archived and idle or unloaded. It also rechecks Git state, files, and process activity. A reopened thread, dirty checkout, or active process can keep its checkout. A hook event does not override any prune setting.

The installer updates a generated LaunchAgent that points to the retired executable. If the job was already loaded, sign in again to load the updated definition. Inspect the registered job with `launchctl print "gui/$(id -u)/com.lanej.stagehand.codex-archive"`. To remove it, run `launchctl bootout "gui/$(id -u)/com.lanej.stagehand.codex-archive"` and remove `~/Library/LaunchAgents/com.lanej.stagehand.codex-archive.plist`.

A retained checkout keeps its task protection. Stagehand finishes the task only after `prune` confirms removal. Earlier versions could mark an archived task finished while keeping its checkout. Stagehand still checks those saved task records so reopening the thread restores protection for the retained checkout.

Codex App also manages its own worktrees. This feature does not adopt or remove app-created worktrees or legacy checkouts without native manager task identity.

