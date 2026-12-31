# Command-line interface

`publisher --help` lists capability groups in human mode and opens the bundled skill index in agent mode. Help for commands with a matching guide includes the workflow and exact syntax in agent mode. Use `PUBLISHER_AGENT=0 publisher --help` to see the full command list from an agent session. Help and skill discovery work without a running coordinator.

Command help lists its arguments, options, and applicable global options. Read-only inspection commands list `--full` for complete results. `--version` displays the application version. Invalid commands, options, missing arguments, and conflicting switches fail before execution.

Run `publisher skill` for offline Markdown guidance. Use `publisher skill publication`, `publisher skill review`, or `publisher skill merge` for a workflow. The guides ship with Publisher and can be read outside a repository without GitHub credentials or a running service.

| Group | Purpose |
| --- | --- |
| `pr` | Initialize and inspect publication guidance, validate and publish caller-written drafts, track PRs, manage subscriptions, and configure merge policy |
| `issue` | Enroll issues, inspect lifecycle evidence, approve brief/publication/follow-up work, answer clarification, and pause/resume/cancel |
| `agent` | Register sessions, inspect registered agents, and read inbox or tracking state |
| `messages` | Inspect frozen messages and revisions, acknowledge receipt, or request their pinned merge |
| `action` | Inspect blockers, accept work, change profiles, and retry delivery |
| `chain` | Queue, inspect, pause, resume, cancel, and reconcile merge operations |
| `dependency`, `reference` | Inspect and explicitly confirm dependencies or dismiss references |
| `job`, `repair`, `conflict` | Manage background jobs, explicitly request rebases, and inspect retained repair evidence |
| `activity` | Read the activity log or record a caller-observed operation |
| `publication` | Inspect and reconcile the standalone publisher's durable receipts |
| `review` | Request, inspect, and explicitly publish an independent Producer review |
| `history` | Read archived submissions and repository policies |

`ack ID`, `merge ID`, and `message ID` remain short commands for agent notifications. Receipt and merge authority remain separate: receiving a command never executes it. Stored digest receipt commands and installed hook entrypoints have narrow compatibility forms; new commands and documentation use capability groups.

Use `--state DIRECTORY` for another coordinator and `--cwd DIRECTORY` for caller context. Identity comes from explicit options or the Publisher or agent session environment. Receipt identity must identify a registered session; receipt does not register one. `--json` requests structured output. Agent detection selects concise JSON with complete result pages automatically, and `--full` is reserved for read-only inspection. Agent event streaming requires explicit full inspection. Use the same read-only command with `--full` and the original page/filter arguments to inspect omitted detail. See [agent output](cli-output.md).

Publisher can infer the caller for `pr track`, `agent register`, `agent inbox`, merge commands that require an actor, and the `read`, `ack`, and `merge` receipt commands.

| Agent | `--harness` | Session source |
| --- | --- | --- |
| Codex | `codex` | `CODEX_THREAD_ID` |
| Pi | `pi` | `PI_SESSION_ID` |
| Claude Code | `claude` | [`CLAUDE_CODE_SESSION_ID`](https://code.claude.com/docs/en/env-vars) in tool shells and hooks |
| OpenCode | `opencode` | [`OPENCODE_SESSION_ID`](https://github.com/anomalyco/opencode/pull/51975) in tool shells that expose it |
| Gemini CLI | `gemini` | [`GEMINI_SESSION_ID`](https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/index.md) in hooks |
| GitHub Copilot CLI | `copilot` | `COPILOT_SESSION_ID` when available, or [the hook's `sessionId`](https://docs.github.com/en/copilot/reference/hooks-reference) passed through `--thread-id` |
| Cursor | `cursor` | [The hook's `session_id`](https://prod.cursor.com/docs/release-notes) passed through `--thread-id` |

Without a session variable, pass `--harness NAME --thread-id ID`. When multiple variables are present, use `--harness NAME` to select one. For existing-agent commands, `--agent-id` takes precedence, followed by `PUBLISHER_AGENT_ID`. Use `--endpoint` or `PUBLISHER_ENDPOINT` to disambiguate multiple registrations. Lookup preserves ownership and recipient checks.

Agents other than Codex register with the local endpoint and pull updates with `publisher agent inbox --applicable-only`. Use `publisher pr track --url URL` for explicit enrollment after publication.

```sh
publisher pr track --url https://github.com/owner/repo/pull/42 --thread-id SESSION
publisher pr list
publisher pr show PR_ID --full
publisher pr auto-merge PR_ID --on --agent-id AGENT_ID --instructions 'After merge, pull latest and reinstall.'
publisher pr policy PR_ID --checks 'Linux checks,macOS checks' --agent-id AGENT_ID
publisher pr policy PR_ID --check 'check (ubuntu-latest, latest)' --check 'check (ubuntu-latest, minimum)' --agent-id AGENT_ID
publisher activity list
publisher history policy owner/repo --policy-version 2 --tier routine
```

`pr policy` updates an active merge entry. Repeat `--check` once per exact GitHub check name, including names with commas.

`pr publish --title TITLE --body-file FILE` uses the caller-written description and local publication contract. It remains a standalone publisher with a separate receipt journal; it does not acquire the daemon lock. The daemon automatically reconciles uncertain legacy publications through scheduled GitHub reads without drafting or creating PRs.

Issue commands and maturity-dependent configuration are in [issue setup](issues.md); [issue flows](issue-flows.md) distinguish approval, dispatch acceptance, verification, and closure.

## Independent review

Start the Producer review service with `producer review serve --socket SOCKET`. Track any accessible open GitHub PR with Publisher, whether public or private, draft or ready for review. Private diffs and snapshot tool results are sent to the configured reviewer model provider. Request an independent review with a stable ID you can reuse if the reply is lost.

```sh
publisher review request https://github.com/owner/repo/pull/42 --producer-socket SOCKET --request-id REVIEW_REQUEST_ID
publisher review status REVIEW_ID --producer-socket SOCKET
publisher review status REVIEW_ID --producer-socket SOCKET --full
publisher review publish REVIEW_ID --producer-socket SOCKET
```

Use the Producer review ID returned by `review request` for the status and publish commands. If the request response is lost, repeat the command with the same URL and request ID to recover an accepted review. `review status` reports the reviewed head after completion. Add `--full` to inspect the findings, guidance, or failure details before publishing. `review publish` explicitly posts a GitHub comment review using the signed-in GitHub account. It verifies the current head and includes findings inline when it can verify their diff locations. Other findings appear in the summary. The command returns the GitHub review link. If the response is lost after sending, repeat the same publish command to reconcile the receipt. Publisher preserves an unconfirmed outcome when it cannot find the original review.

When the target revision has `.publisher/review-intake.json`, add `--assessment FILE` to a new review request. Publisher requires the saved PR description to pass the assessed level's template before sending the request to Producer. [Generate and check a review description](pr-review-planning.md#check-the-description-before-requesting-review).
