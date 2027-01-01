# Polling, quota forecasts, and auto-merge

Publisher owns auto-merge. It does not need GitHub's repository-wide auto-merge setting or register GitHub auto-merge requests. A tracked PR starts with auto-merge off; enrollment and reference discovery never arm it.

## Auto-merge switch

In **Tracking**, press **a** to toggle the **Auto merge** preference for the selected PR. Agents use:

```sh
publisher pr auto-merge https://github.com/owner/repo/pull/42 --on --agent-id OWNER_ID
publisher pr ready https://github.com/owner/repo/pull/42 --head FULL_SHA --agent-id OWNER_ID
publisher pr auto-merge https://github.com/owner/repo/pull/42 --off --agent-id OWNER_ID
```

Turning the switch on explicitly queues that PR and discovers expected check names from its complete cached check/workflow evidence. An empty check set still requires the owner to declare a no-CI policy; it never silently passes. The switch does not replace the owning agent's assessment of the exact head. Pending provider reviews block assessment and merging; actionable feedback requires an explicit current-head/current-feedback owner assessment. Manual `pr ready` records assessment while leaving auto-merge off and does not resolve or acknowledge review actions. New heads, target/owner/enrollment changes, actionable feedback, or policy changes invalidate readiness. Existing dependency and GitHub eligibility gates remain in force. A paused or cancelled chain takes precedence over the switch.

Turning the switch off revokes future dispatch and clears readiness. A push or merge already accepted by the remote may finish; Publisher keeps observing and reporting its outcome. Schema 14 stores `autoMerge` on merge entries. The upgrade preserves older **explicitly queued** entries as enabled and never creates entries for other tracked PRs. Earlier coordinators cannot reopen this schema.

Merges use GitHub's asynchronous API with an expected head SHA and no rule bypass. Accepted request UUIDs and next-check deadlines are stored on the existing operation. Restart resumes result polling, never resubmits the merge. Unknown outcomes retain the operation lease; HTTP 409 means an existing remote request may still be running, not a definite failure. Native stacked PRs wait for all open predecessors to merge and their target branch to settle, preventing one switch from implicitly merging unselected downstack PRs. Retargeted or changed heads require renewed owner assessment.

Independent check-run IDs remain independent. Only cancelled workflow suites with a later successful invocation of the same workflow definition, automatic trigger, and head are omitted from the merge gate; the check-suite identity links their jobs. Failure/pending evidence and unknown suite relationships remain blocking. The original evidence remains in tracking history.

## Repository check substitutions

When Publisher infers expected checks, an owner-bound `publisher.toml` can replace the observed names of a substitutable workflow or job with a group of requirements. A rule applies if any exact name in `replace` was observed. Every name in `require` then becomes expected, including jobs GitHub has yet to expose. Explicit check declarations and GitHub-required contexts take precedence and are preserved. Inferred entries under configured rules re-evaluate current applicability and later check observations before merging. Entries with previously saved check declarations retain them.

```toml
[[merging.check_substitutions]]
base = "master"
owner_prs_only = true
replace = ["resources (macos-latest)", "Pi shared resources", "resources (ubuntu-latest)"]
require = ["resources (ubuntu-latest)", "merge-status:Pi macOS verification"]
```

The optional `base` limits a rule to the exact target branch. `owner_prs_only` requires both the repository owner's GitHub login as the PR author and a head branch in the same repository. Missing or different source evidence keeps the ordinary hosted check requirements. If a previously applicable and observed substitution is revoked, Publisher requires the original names listed in `replace` that were absent from its `require` list.

After owner assessment, the regular merge scheduler can proceed once Linux and the current test-merge status pass, even while the hosted macOS job is queued. Receipt-based Ready offers still follow completion of the tracked head checks. See [merge chains](merge-chains.md#queue-and-assess) for the exact test-merge requirement.

## Shared scheduler and cached views

The coordinator owns one scheduler and one timer for capability deadlines and input changes. Tracking, notifications and merge reconciliation register work with that scheduler and retain their eligibility and freshness rules. The dashboard heartbeat defaults to five seconds and does not drive capability polling. GitHub evidence reads and mutations, including pagination, logs, GraphQL and merge operations, pass through the shared dispatch gate. Optional Event Streams use the same gate for subscription requests and stream connections.

Optional failure-log enrichment has a five-second total budget, including queue wait. If it expires, the notification proceeds with its evidence link and no excerpt.

Requests are serialized, with a default minimum two-second gap after completion before another starts. This conservative gap also covers slow authentication before an HTTP send. Long requests can slow throughput; delayed ticks never cause catch-up bursts. Interactive requests alternate with waiting background requests, oldest first within each class. GitHub cooldowns take precedence, independently for REST and GraphQL unless a secondary limit pauses both.

Unchanged PR observations back off from **1 → 2 → 4 → 8 → 15 minutes**. Pending check evidence retains a two-minute ceiling. Head, target, lifecycle, checks, reviews, feedback or description changes reset the interval. Refresh actions and notification hints request earlier work without bypassing dispatch spacing or cooldowns.

The dashboard subscribes to its selected object with `WatchDashboard`. It receives an initial stored frame, then another on each scheduler tick. Switching tabs or PRs changes the subscription; it does not directly fetch GitHub. Global Activity and GitHub views present local coordinator data. Reviews register interest in a public PR without enrolling it or changing ownership. Closing a view removes that interest; tracked PR monitoring continues independently.

Pressing `u` queues a refresh for the next available slot. Repeated requests collapse into existing work. Cached content remains visible with refresh status and observation time; a cache miss is pending, not a failed read. Errors retain the previous successful view and their own attempt metadata. “Next eligible” describes the scheduling deadline; requests may wait longer for pacing or cooldowns.

Optional `config.json` settings:

```json
{"polling":{"tickMs":5000,"requestSpacingMs":2000,"minimumMs":60000,"maximumMs":900000,"activeMaximumMs":120000}}
```

`tickMs` controls the dashboard heartbeat and is an integer from 100 ms to one minute. `requestSpacingMs` independently controls physical GitHub request pacing and is an integer from 100 ms to one hour. The PR polling minimum is at least one second, the maximum at most one hour, and the active ceiling lies within those bounds. Omitting settings preserves the defaults above.

Schema 15 stores tracking/review schedules, review views and dispatch/cooldown deadlines. Restart retains backoff, requeues interrupted reads and preserves asynchronous merge identities. Review cache storage is bounded to 128 views and 16 MiB, evicting the oldest written view. Reopening an evicted view queues a refresh; reopening a failed first load preserves its retry deadline unless explicitly refreshed. Older coordinators reject schema 15.

The GitHub dashboard shows cadence, queued/in-flight requests, next dispatch and cooldowns alongside the existing budget forecasts. Display updates do not consume GitHub requests.

## GitHub Event Streams

Publisher enables GitHub Event Streams by default for actively watched and draining PRs. Live hints require Publisher's existing GitHub authentication and [Event Streams preview access](https://docs.github.com/en/integrations/how-tos/using-github-event-streams) for that account on GitHub.com. Polling remains available when access is unavailable. To opt out, set `"eventStreams": false` in `config.json` and restart the coordinator. The shared Octokit client uses the existing `gh auth token` integration without requiring the CLI's `gh event` commands.

```json
{"eventStreams":false}
```

Octokit creates subscriptions and opens authenticated streaming responses for reviews, PR lifecycle changes, head changes, merge conflicts, and completed check suites. Platform streams decode UTF-8, and the `eventsource-parser` library handles SSE framing, comments, and bounded buffering. Each event and stream attachment queues the existing PR refresh. Notifications carry no review or merge authority: Publisher fetches current evidence and applies its ordinary policies. Multiple hints coalesce; a hint received during a read queues one follow-up after that read, respecting request pacing and cooldowns.

Periodic polling remains active because streams have no replay, may deliver duplicates or out-of-order events, and do not cover ordinary PR conversation comments or REST commit statuses. GitHub sends a hint when a check suite completes. Polling can discover an individual failed job while other jobs in that suite are still running. Check-suite completion does not establish that every required check passed. The coordinator reconnects through its work scheduler; the subscription API reuses an existing subscription or creates a replacement after expiry. Attachment hints refresh any state missed during a gap.

At most 20 active PRs receive listeners, in enrollment order; remaining PRs retain polling. Initial connections and retries use the shared work scheduler, the configured request spacing, and known REST cooldowns. Unexpected stream failures retry from 30 seconds up to 15 minutes. Authentication rejection or unavailable preview access disables event listeners for that coordinator session, with an Activity entry; a missing or forbidden PR disables only that PR's listener. Polling continues. Restart Publisher after correcting access. Untracking or archiving a PR closes its stream, and coordinator shutdown aborts and joins active listeners.

Subscription requests and stream handshakes share Publisher's SDK authentication, dispatch gate, quota counters, and cooldowns. The gate is released once stream headers arrive; an open stream does not hold a dispatch slot or prevent ordinary reads. GitHub limits active subscriptions per account and expires them after 24 hours. Closing a listener leaves its subscription to expire or be reused; Publisher does not delete subscriptions that another client may share. Account subscription exhaustion leaves polling available while listener retries remain bounded.

## Dashboard forecast

The GitHub panel and its header distinguish **On track**, **Limit before reset**, **Quota exhausted**, and unavailable evidence. A forecast includes the recent units/hour, observation window, and projected balance at reset or exhaustion time. Times use the configured presentation timezone.

Forecasts use changes in GitHub's reported remaining balance within the same reset window, so REST requests and GraphQL points stay distinct and other tools sharing authentication count toward the estimate. No additional requests are made to calculate the forecast. At least two minutes of observations are required; history is bounded to ten minutes with at most one sample per minute. Observations older than three minutes, changed/reset balances, and insufficient history produce an unknown forecast. An observed zero balance is exhausted immediately without inventing a burn rate. These are estimates at the recent pace, not guarantees about future traffic.

## Upgrading older installs

Startup applies retirement to cached, settled **merged** PRs before polling. Complete terminal check evidence, complete review/feedback coverage with no pending reviews, and no waiting check watch are required; history, ownership, and unread deliveries remain intact. Incomplete merged PRs keep draining, while closed-but-unmerged PRs still receive fresh verification and can be reactivated by notifications. Explicitly disabled records stay disabled. This avoids fetching every old merged PR just to retire it after an upgrade.
