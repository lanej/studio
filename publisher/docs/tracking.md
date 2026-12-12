# PR tracking and Codex handoffs

Tracking belongs to the TypeScript coordinator; the OpenTUI dashboard is its client. Tracked PRs exist independently of summary jobs. GitHub observations, pending actions, notification delivery, and worker completion have separate meanings.

## Enroll a PR

Start the coordinator with `bin/publisher serve`, then register a PR from its owning session:

```sh
bin/publisher pr track --url https://github.com/OWNER/REPO/pull/123 --harness codex --thread-id THREAD_ID --label 'Review session'
bin/publisher pr list
bin/publisher agent status --json
bin/publisher pr refresh PR_ID
bin/publisher action list PR_ID
```

Use the same `--state DIR` on every command when selecting a nondefault state directory. Open Diagnostics with **d**, then **4 Tracking**, to see ownership, observation freshness, pending actions, profile, and delivery state even when the PR has no worker runs. Press `u` to refresh. Reviews, Output and Runtime are available in the same diagnostic navigation. Private tracking shows check and effective-review metadata in Tracking; accessible public and private review messages appear in Reviews.

The dashboard follows coordinator changes through a shared retained state projection. Its five-second heartbeat refreshes usage and timing fields without reloading unchanged state. Event streams sleep until committed events arrive. Local snapshot reads and event-stream updates do not themselves fetch GitHub data; the Reviews view loads its selected PR separately. Unchanged Markdown and wrapped content reuse a single cached rendering, bounded to 256 KiB of source and 1 MiB of output. Content, width, and theme changes invalidate that rendering. Once GitHub observes a PR as merged or closed, its action records appear under **Action history** and do not count as current outstanding actions. Their recorded states, failed-check evidence, and delivery receipts remain intact.

Tracking accepts private PRs through your existing `gh` access. It does not send private PR bodies or review messages to Pi. Summary jobs remain public-only. GitHub metadata and local state may still be sensitive; the coordinator's state directory and socket retain owner-only access.

Open PRs refresh immediately and every minute. Closed/merged PRs remain visible and stop automatic refresh after any existing check watch finishes or is cancelled; explicitly refresh or reenroll to inspect a later reopening. Refresh failures retain the last successful observation and its original timestamp. Check/review collections are capped at 1,000 records per source; incomplete collections cannot establish new effective blockers or resolve existing ones. Unknown mergeability is never interpreted as conflict-free.

PR lifecycle, head, PR-reported base, current target, and mergeability are read through GraphQL batches of at most ten requests. Metadata is read again after collecting check, workflow, and review evidence to reject revisions that changed during the refresh. Paginated collections retain their REST endpoints and coverage limits. The coordinator shares a serialized GitHub read queue and a bounded in-memory REST response cache across tracking, repairs, submissions, and the review client. Cached bodies are reused only after GitHub responds `304 Not Modified` to an authenticated conditional request; cached timestamps alone do not establish a fresh observation. The cache holds at most 128 responses and 16 MiB and is rebuilt after restart.

Rate-limit responses pause reads until GitHub's `Retry-After` or exhausted-budget reset deadline, with increasing delays when no deadline is provided. REST and GraphQL budgets are tracked separately. Automatic tracking refreshes and repair verification honor the deadline while retaining prior observations and reporting the rate limit. Publisher's inbox and activity feed describe previously observed events; they cannot replace GitHub observations of new changes.

## Actions and ownership

Actions represent confirmed merge conflicts, current-head failed checks, effective changes-requested reviews, informational review feedback, and completed/superseded check-watch reports. Repeated observations do not create duplicate unfinished actions. A recurring blocker after resolution creates another action, preserving the earlier episode.

```sh
bin/publisher action show ACTION_ID
bin/publisher action ack ACTION_ID --agent-id AGENT_ID
bin/publisher action start ACTION_ID --agent-id AGENT_ID
bin/publisher pr assign PR_ID --thread-id NEW_THREAD_ID
bin/publisher pr untrack PR_ID
```

Acknowledgment and work reporting require the current owner's agent ID. This is a local ownership contract, not authentication against other unrestricted processes under the same account. Reassignment resets unfinished actions to open, preserves ownership history in events, and cancels pending deliveries to the old owner. Same-owner enrollment resumes an untracked PR. Untracking disables polling and delivery while retaining history.

Only a later GitHub observation resolves a blocker. New heads supersede obsolete conflict/check actions. A push alone does not resolve requested changes. Closing or merging supersedes remaining actions. Worker success or an agent's prose is not verification that GitHub changed.

## Codex delivery

The Codex adapter attaches to the existing daemon using WebSocket frames over its local Unix socket. It does not start/restart the daemon or change Codex configuration. The CLI's `app-server proxy` is a raw byte proxy, so newline JSON over that proxy is not an app-server connection.

The default `turn` delivery reads thread status, resumes only unloaded threads, waits for busy threads, and starts a triage turn. This requires an app-server that can own the thread. A standalone daemon cannot resume a thread already owned by the desktop app.

For desktop-owned threads, opt into the installed Codex 0.167.1 experimental queue API:

```json
{"endpoints":{"local":{"delivery":"queue"}}}
```

Queue mode enables the experimental API capability and calls `thread/queue/add` with the stable delivery ID as `clientUserMessageId`. It retains the returned queue ID and reconciles uncertain admission through `thread/queue/list`, then thread history. Queue acceptance does not establish receipt, wake an idle desktop agent, or acknowledge the blocker. Publisher does not call `thread/queue/start`, resume the desktop thread, or change its model, permissions, working directory, or instructions. A live Codex 0.167.1 desktop trial consumed a queued probe as an incoming message after the active turn completed; see [the acceptance record](live-acceptance.md#desktop-queue-delivery). Queue mode remains opt-in. Unattended idle wakeup remains unverified.

Neither mode claims exclusive ownership of Codex scheduling.

Notifications contain a stable delivery marker, PR/head evidence, profile preferences, and acknowledgment/inspection argv using the coordinator's exact Bun executable, CLI path, and state directory. They request triage and reporting only, not repairs or pushes. A profile's model preference does not change the originating thread's model.

A successful app-server response means transport admission, not recipient receipt. The receiving agent records this message's receipt through `acknowledge-message`; `acknowledge` separately accepts its action. If its sandbox cannot connect to Publisher's socket, it must use its existing host approval flow or report that limitation. Publisher never bypasses that boundary, writes SQLite through the agent, or auto-approves host requests.

New messages retain immutable text before transport access. Transient delivery failures retry after 5, 30, then at most every 120 seconds while applicable; explicit app-server rejection remains unavailable and visible. Unknown acceptance becomes uncertain. Accepted unread messages are rechecked after five minutes. Publisher checks queue and thread history before replay: a matching queue/history record defers resend, a lookup failure retains the message and retries the lookup after a minute, and absence permits replay using the same ID and exact text. Bounded absence cannot prove rejection, so duplicate receipt remains possible. Restart retains receipt-check deadlines and recovers interrupted sends as uncertain. Historical sends without frozen text are not reconstructed or automatically replayed.

```sh
bin/publisher agent status --json
bin/publisher action retry-delivery DELIVERY_ID
```

Explicit retry resets backoff while retaining numbered attempts; messages already acknowledged cannot be retried. Retrying an uncertain delivery can duplicate work if the earlier message was accepted; inspect the thread before requesting it.

## Profiles and future harnesses

Configuration defaults to `$XDG_CONFIG_HOME/octo-manager/config.json`, or `~/.config/octo-manager/config.json`. Override with `serve --config PATH`. Configuration is validated at startup and is not hot-reloaded.

```json
{
  "profiles": {
    "go-lint": {
      "instructions": "Inspect the lint output and identify the smallest correction. Report only; do not edit or push.",
      "harness": "codex",
      "model": "YOUR_CHEAPER_MODEL"
    }
  },
  "rules": [
    { "kind": "check_failed", "checkName": "Go lint", "profile": "go-lint" }
  ],
  "endpoints": {
    "local": { "socket": "/absolute/path/to/app-server-control.sock" }
  }
}
```

Rules are evaluated in order; the first matching blocker kind and optional exact check name selects the profile. Defaults cover conflicts, failed checks, and requested changes. Profiles are copied onto actions. Reprofile unfinished actions explicitly after restarting with new configuration:

```sh
bin/publisher action reprofile ACTION_ID
```

Agent references identify a harness, endpoint, and opaque session ID. Codex is the only implemented delivery adapter; unsupported registrations fail clearly. Harness versions are observations, not identity: agent records retain the last observed runtime, and each delivery attempt snapshots its observed version. Repair execution, harness/model dispatch, agent pools, and Paseo remain future clients of these records.

## Storage and protocol

The additive SQLite migration preserves existing jobs, events, and instance identity. Six tracking tables separate destinations, tracked PRs, immutable observations, actions, deliveries, and attempts. Strict column types, enum checks, foreign keys, and a partial unique index enforce structural invariants. State changes and their events commit atomically. Existing jobs are not automatically enrolled because their owners are unknown.

Delivery and attempt JSON can additionally retain `queueId`, the opaque Codex admission receipt. Delivered progress can include a presentation `note` describing queue acceptance; it is not agent acknowledgment. These optional fields require no SQLite migration, and older records remain readable.

All timestamps are integer Unix milliseconds. Event sequence numbers determine ordering. Observations and events are retained without automatic pruning in this increment. Connect snapshots expose tracking alongside jobs; event `pr_id` and `action_id` distinguish tracking from worker activity. `ListEvents` and `Watch` accept a PR filter or a job filter, never both.

The app-server adapter uses request types generated with Codex 0.167.1 and its experimental API surface. Regenerate using `bun scripts/generate-codex-types.ts` with that CLI version; review compatibility before changing the pin. The script retains only the required generated type dependency closure. Controlled transport tests exercise actual WebSocket framing, unchanged turn settings, and uncertain acceptance after disconnect.

## Target revisions and delivery diagnostics

Open-PR observations retain GitHub’s PR-reported `baseSha` separately from `targetBase: { ref, sha }`, read from the current target branch ref. GitHub can retain an older ancestor in the PR payload after the target branch advances. Conflict actions use the independently read target SHA and branch name. The reader brackets collection reads with target-ref and PR checks; a changed head, target, lifecycle, or mergeability rejects the refresh and retains the preceding observation. These bounded reads do not establish an atomic GitHub snapshot. Fetch and verify refs before executing a repair.

The dashboard labels the PR-reported base and current target separately. Historical observations lack current-target evidence; closed PR observations do not require a surviving target branch. Legacy conflict notifications explicitly mark an unverified target rather than relabeling the old SHA as current.

Codex RPC rejections retain the method, error code, bounded upstream message, and observed runtime version in the existing delivery and attempt reasons. Terminal controls are removed. Explicit rejection remains distinct from uncertain acceptance; lookup failure does not trigger a blind resend; unread-message recovery follows the inbox policy below.


## Terminal links

Tracking uses compact OSC 8 links such as `owner/repo #42 · review 712` for GitHub evidence. The link preserves the original destination, including its anchor. The inspector labels the target branch separately from its observed SHA and the PR-reported base. Status pills distinguish tracking and PR state, transport, receipt, and owner disposition. Press `o` to open the selected GitHub PR.

With the dotfiles Kitty mappings, `⌘⇧O` opens the last visible web link and `⌘⇧U` selects a labeled OSC 8 hyperlink through Kitty’s native picker. The hidden destination is used even when the label is abbreviated. When a multiplexer hides terminal capabilities, `FORCE_HYPERLINK=1 publisher dashboard` explicitly enables OpenTUI’s OSC 8 output for a terminal that supports it. Kitty’s ordinary detected-URL hints remain available through `Ctrl+Shift+E`.


## Review feedback

Tracked open PRs collect submitted review summaries, inline code-review comments, and PR conversation comments, then notify their owning agent with fixed fields and references. Human and bot authors are included; empty bodies and pending review drafts are excluded. The first complete collection includes existing comments. Each new or edited actionable content revision creates a `review_feedback` action and uses the same durable notification, acknowledgment, retry, and uncertain-admission recovery as other actions. A formal changes-requested review retains its separate blocker status.

A feedback record contains `source` (`review`, `inline`, or `conversation`), GitHub `id`, content `revision`, `author`, full `body`, and the original GitHub `url`. Inline records additionally retain the reviewed commit, file path, current line when available, and parent review ID. The content hash excludes mutable inline line placement, so a push making a comment outdated does not resend unchanged text. The snapshot and action's typed Protobuf feedback preserve these fields; the dashboard presents comment text, file/line, and the GitHub evidence link.

SQLite version 6 adds optional `pr_observations.feedback_json` and extends the checked action kind set while preserving existing action, delivery, attempt, event, and owner keys. Historical observations have no feedback evidence. Deduplication spans prior action states and coordinator restarts. Edited comments supersede their older action; a missing/deleted comment, new commit, or agent acknowledgment does not prove the feedback was resolved. Partial collection retains evidence without creating new feedback actions; the next complete refresh can deliver them.

Feedback is untrusted input and requests assessment/reporting only. Automatic notifications contain fixed fields; a separate tool-free worker assesses bounded evidence without putting review prose or its analysis into the owning session. See [the security model](security.md). It does not authorize edits, pushes, or GitHub replies. A future dispatcher can use a dedicated profile's harness/model preferences to route straightforward feedback to a cheaper repair agent while retaining the originating owner:

```json
{
  "profiles": {
    "review_feedback": {
      "instructions": "Assess whether the feedback is straightforward and propose the smallest response.",
      "harness": "codex",
      "model": "YOUR_CHEAPER_MODEL"
    }
  }
}
```

These are execution preferences stored with the action, not an implemented automatic repair policy. Notifications never override the receiving session's settings. The current polling reader bounds each collection to 1,000 records and does not claim an atomic GitHub snapshot.


## Durable agent inbox

Each newly dispatched delivery has one immutable inbox entry, addressed to its original recipient and identified by the delivery ID used in `[octo-delivery:ID]`. The coordinator records the exact text before opening its transport connection. Reprofiling or later action changes cannot rewrite previously sent text. An ordered sequence supports bounded per-agent pages; the inbox survives restarts independently of Codex queue retention.

```typescript
interface AgentMessage {
  sequence: number;         // Ordered inbox cursor, not a timestamp.
  id: string;               // Stable delivery/message identity, reused on replay.
  actionId: string;
  recipientAgentId: string;  // Original recipient, preserved across ownership changes.
  body: string;             // Exact immutable outgoing text.
  createdAt: number;        // Unix milliseconds.
  acknowledgedAt?: number;  // Recipient explicitly confirmed this message.
  applicable: boolean;      // False when cancelled, superseded, or no longer assigned.
}
```

Use the supplied message-specific receipt argv immediately after reading. A receipt means only that this message reached the recipient. It neither accepts nor resolves its action. If a replayed marker is already handled, record receipt again (idempotently) and avoid repeating work. Inspect the action's current owner and state before responding to old evidence. Messages for former owners remain in their historical inbox with `applicable: false`; they are not reassigned or replayed as current work.

```sh
bin/publisher agent inbox --agent-id AGENT_ID --json
bin/publisher agent inbox --agent-id AGENT_ID --after SEQUENCE --json
bin/publisher action ack-message DELIVERY_ID --agent-id AGENT_ID
bin/publisher agent inbox --agent-id AGENT_ID --include-acknowledged --json
```

`ListAgentMessages` returns at most 200 messages, `next_sequence`, and `has_more`. It defaults to unacknowledged records for the requested agent; inspect `applicable` before acting. Start unread recovery from sequence zero after reconnecting so a cursor advanced past an unacknowledged message does not hide it. A response cursor is a paging position, not a cumulative acknowledgment. `AcknowledgeMessage(id, agent_id)` records a delivery-specific, immutable receipt and rejects another recipient. These identifiers fit the existing owner-only local API contract; they are not cryptographic agent authentication.

The dashboard presents transport status and recipient receipt separately; Activity records receipt separately from action progress. Automatic recovery stops after receipt or when the message becomes inapplicable. Queue/history lookup failures are retained visibly rather than represented as failed sends. Replay is at least once, with stable IDs for recipient duplicate detection, and does not guarantee exactly-once execution or unattended wakeup. Agents can pull their unread inbox even when the transport is unavailable; automatic session-start inbox enrollment remains a separate integration.

When GitHub reports a tracked PR as merged and there is no live or merged queue entry, the owner and subscribers receive a merge confirmation in their durable inbox. The confirmation records the observed PR head. Repeated refreshes and restarts reuse the outcome, including its receipts. Startup also recovers confirmations for previously observed merges without a queue outcome, including archived PRs with tracking enabled.

SQLite version 7 adds `delivery_messages`, preserving all existing identities and histories. Payload/destination/receipt constraints prevent rewriting stored evidence. Older accepted or uncertain deliveries have unknown original payloads and no synthesized inbox entry; their legacy status remains visible. A pending legacy delivery gets frozen text when it is first attempted under this version.


## Background check completion

Enroll the PR once, then continue working. Publisher owns polling and returns check completion and actionable failures through the owning agent's durable inbox; the caller does not run a blocking `gh pr checks --watch` loop.

```sh
bin/publisher pr track --url https://github.com/OWNER/REPO/pull/NUMBER --thread-id "$CODEX_THREAD_ID"
```

Every observed head of an enrolled open PR gets a persistent check watch. Each watch has a PR, exact `headSha`, generation number, `state` (`waiting`, `completed`, `superseded`, or `cancelled`), collected check evidence, and millisecond timestamps. Workflow runs are read independently by head SHA so queued workflows without materialized jobs prevent premature completion. The first complete observation can report already-finished checks. Empty check lists, unknown conclusions, pending/running executions, and partial/unavailable source reads remain waiting. Both commit statuses/check runs and workflow coverage must be complete.

When all known executions reach terminal states, Publisher retains the result in the persistent check watch. Completed success and neutral/skipped results produce a short, head-pinned completion notice for an open PR. Supersession stays silent. Check conclusions and GitHub conflict status are presented separately; this does not establish approvals or branch-protection eligibility. Failed jobs use the existing `check_failed` action; a failed completed watch creates a `check_results` action only for failures not already represented by a reported job or its workflow run. Successful completion uses the same durable delivery and receipt path, without a failed-run label. Full watch evidence remains available through explicit `tracking --full` inspection. Failed messages follow the [agent message standard](agent-messages.md): fixed status fields and action references, with untrusted evidence available on demand.

Previously observed executions are retained even if a later response omits them. A missing unresolved execution keeps both the observation and watch unconfirmed; missing terminal outcomes remain in the raw evidence. Each refresh reconciles at most ten missing check executions against their exact GitHub Actions job, validating repository, check identity, head, run and attempt. A durable cursor advances over the selected missing executions before those reads, so unavailable jobs do not starve later executions after restart. Failed or mismatched lookups retain the prior evidence and incomplete-coverage reason; rate limits retain the shared cooldown. This also repairs older stored watches without run/attempt metadata through ordinary refreshes. A positively newer status in the same context or a newer attempt of the same workflow can replace prior evidence. An Actions job is superseded only after its verified run and attempt identify a later attempt of that exact run; equal names across unrelated or concurrent workflows provide no proof. Raw job outcomes, including earlier failures, remain inspectable even when a later attempt replaces them in the current result. New generations require positively observed new, restarted, or changed executions, rather than removal alone. A result is a snapshot of observed executions and cannot predict future runs.

A changed PR head silently supersedes the old watch and starts a watch for the new head. Existing waiting watches continue after the PR closes or merges. Untracking cancels waiting watches and notification delivery while retaining history. A PR with no executions stays waiting until checks appear or tracking is stopped; Publisher does not guess that an empty list passed.

The Tracking view shows watches and linked completion details; `tracking --json` exposes typed `checkWatches` alongside actions, deliveries, and receipts. Watches, results, and callback creation commit with observations in SQLite version 8. Restart resumes waiting watches and does not duplicate failures. Queued successful completion survives restart. Superseded-watch actions are retired without rewriting message history; previously retired success notices are not resurrected. The `check_results` execution profile can retain future harness/model preferences; it does not launch a repair agent or change the recipient's settings. Automatic enrollment of every agent-created PR remains separate from this enrolled-PR watch.

New notifications contain actionable evidence without repeated policy or command arrays. The service confirms receipt when the native client message ID and exact immutable text appear together as user input in the owning Codex thread. Historical text with an embedded receipt marker can still be matched by exact body when the native ID is absent. Queue admission, assistant echoes and altered copies do not qualify. This records a host receipt, not model processing or action acceptance/resolution. Explicit receipt and inbox commands remain available for manual recovery. Previously stored messages remain unchanged.

Known bot lifecycle and no-findings summaries remain in observations without creating feedback actions or deliveries; see the [review lifecycle filter](categorization.md#author-dependent-heuristics). Human and inline feedback and unknown provider formats remain eligible.

## Automatic retirement

See [PR monitoring retirement](retirement.md) for the watching/draining/archived lifecycle, 24-hour incomplete-result cutoff and notification-driven reopening. Automatic archival retains applicable unread delivery; explicit `untrack` remains an immediate stop.

Coordinator GitHub HTTP calls use the official Octokit core client. Each coordinator process obtains one credential through `gh auth token --hostname github.com` on its first API call and keeps it only in memory; restart after changing credentials. The shared client owns conditional caching, quota metrics, cooldowns and serialization, with no SDK retry plugin. Notification polling retains provider retry deadlines durably across restart. Responses remain bounded to 2 MiB; failed-job log excerpts may be unavailable for larger logs.
