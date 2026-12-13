# Agent message standard

An unsolicited message must give the receiving agent a concrete decision, requested action or relevant outcome. Keep the initial context small; retain evidence and delivery history for explicit inspection. A message is a request to consider work within existing task authority, not a grant of new authority.

## Message and item model

Automatic messages link to the PR or issue. To inspect evidence, run `publisher read URL` with that link. Publisher returns current applicable items for the calling recipient, including previously received items, and records receipt only for the items returned. Each response covers up to 20 items and includes the object URL and its highest returned inbox sequence. When `hasMore` is true, continue with `publisher read URL --after SEQUENCE`. Reads never advance receipt for another object or recipient.

Updates created before an object has a URL, such as a submission awaiting input, show a fixed status. Use the recipient inbox to inspect an unlinked update.

For an alternate coordinator, pass its state directory as `--state DIRECTORY`. Codex session-start guidance supplies the configured directory.

A public message belongs to one recipient and contains one or more typed items under one immutable ID. A queued message contains at most 20 items and 6,000 UTF-8 bytes of rendered context; a direct delivery contains one item. Each item retains its own identity, applicability and receipt information. A message may contain several kinds of item and more than one PR.

The frozen membership and original rendered text do not change. New membership or rendered content creates a new message ID. Producer state, item applicability and receipt timestamps are current inspection views and can change without rewriting that delivery. Missing history appears as an unavailable item rather than disappearing from the collection.


`publisher read URL` or `publisher read ID` retrieves every item’s evidence and records delivery in one call. It labels producer content as untrusted, separates current operator instructions by the original item IDs to which they apply, and does not accept work or merge. It omits redundant original rendered bodies and bypasses ordinary compact-output truncation so findings are not silently lost. Agent mode presents a single eligible Ready check result as a flat receipt. Mixed messages and assessed findings retain their item structure and scoped instructions. See [agent CLI output](cli-output.md) for field names and eligibility conditions. Use `message ID --full` for complete read-only inspection. Evidence responses are preflighted against a 4 MiB budget within the coordinator’s 16 MiB transport response limit; oversized or unencodable evidence fails without recording receipt. Retrying reads the same frozen membership; source detail and operator policy are current views.

An applicable failed-check read returns a diagnostic beside the affected execution, duration and run link. Publisher prefers a verified failed-step log excerpt, then a failure annotation for that check, then the check run’s own output. In agent output, a check duration reads as `27s` or `2m 46s`, and the annotation’s `location` combines the file and any reported line or range, such as `scripts/test-standalone.ts:181` or `src/config.ts:18-22`. Publisher can recover an immediately preceding exception header from an exact stack-frame match in the verified job log. Only the failed-step log source identifies a step. All three sources are untrusted evidence and appear on explicit read. Automatic notices show the fixed reason and object reference.

`publisher message ID` remains read-only and inspects the entire message as safe metadata. `--full` deliberately exposes untrusted producer details and original text. `publisher ack ID` records delivery for the original members only; it does not accept or resolve their work. Owner-authorized merging remains a separate operation. The [typed API](../proto/octomanager/v2/notifications.proto) defines `NotificationMessage`, `NotificationItem` and their variants; [API guidance](api.md) describes compatibility.

When Publisher observes that a queued item no longer needs attention, it withdraws the digest or replaces it with the remaining items. An accepted owner assessment removes covered review feedback from that owner's queue. If the old message reaches the agent, `publisher read ID` labels stale items and omits their instructions while recording receipt.

## What merits delivery

- Deliver failed checks, conflicts, change-requesting reviews, and new or edited review feedback that needs assessment.
- Reassess unchanged review feedback when its PR head changes. A recipient who already received a completed assessment notice for that comment revision in the same role does not receive another automatic assessment notice for the new head. Newly edited feedback and recipients who have not received the finding remain eligible.
- Deliver one completion notice per completed check-watch generation for an open PR, including successful checks. Completion requests merge assessment; it does not establish approvals, branch protection compliance or permission to merge.
- Suppress a failed workflow summary already covered by a reported job failure, while retaining unrelated failures.
- Deliver applicable participant, issue, submission and explicitly requested merge-workflow updates when they communicate a decision, outstanding work or relevant outcome.
- Keep discovered PR/issue links in explicit reference inspection. A discovered link alone does not create work or merit an unsolicited workflow notice. Historical reference-only notices remain stored and are excluded from automatic delivery without recording receipt.
- Keep known bot lifecycle messages, clean review summaries, superseded watches and obsolete revisions quiet. Do not treat an ordinary occurrence of a word such as “running” as a filter.

The [categorization engine](categorization.md) uses typed results and narrowly recognized provider formats. Human feedback, inline comments, malformed metadata, unfamiliar formats and contradictory bot text remain available for assessment. An edit containing findings creates a normal feedback action; a later recognized no-findings revision can supersede the earlier revision without another notification. Raw evidence and receipts remain in history.

## Automatic content catalog

Automatic evidence projections use fixed labels and coordinator-owned metadata. They exclude GitHub prose, author and reviewer names, provider check names, paths, log excerpts, arbitrary evidence URLs and model analysis. A blocking check can show the operator's exact-match display label from repository policy. Explicit inspection retains validated commit evidence and can include separately trusted operator instructions. [The security model](security.md) defines the trust boundary and explicit inspection risks.

| Label | Meaning and receiving-agent decision |
| --- | --- |
| `Resolve the merge conflict` / `Merge conflict` | The tracked revisions conflict. The owning agent sees the requested action and uses existing task authority to choose a repair. Subscribers see the observed status. |
| `Fix failing checks` / `Checks failed` | Owners of open PRs see the next action. Subscribers and owners receiving a final result after closure see the observed status. Inspect the retained execution evidence before acting under existing task authority. |
| `Address the requested changes` / `Changes requested` | A change-requesting review was observed; inspect its scope and reviewed revision. |
| `Address the review feedback` / `Review feedback` | New or edited feedback needs assessment; the notification is not a finding-correctness verdict. |
| `Checks passed` | The recorded check results are successful; eligibility and owner review still need their separate checks. |
| `Checks completed` | A watch completed with other conclusions, such as neutral/skipped results; inspect the complete conclusions. |
| `Participants changed` | The PR's owner/listener roster changed; inspect membership when coordination is needed. |
| `Submission update` | A retained submission callback has changed state or needs input; inspect the submission item. |
| `Merge workflow update` | An explicitly requested merge workflow has a relevant state change; inspect the merge entry's typed state and details. |
| `Merged` | GitHub confirmed the merge through a queue outcome or the tracked PR's observed lifecycle. Perform only follow-up already authorized by the task. |
| `Issue update` | An issue lifecycle has an outstanding waiting condition or reaches Done; inspect its stage and waiting state. |
| `Publisher update` | A legacy/fallback projection could not provide a more specific label; the label alone is not a reason to notify. |

Queued readiness presentation can replace an ordinary completion title with the following fixed labels. These labels summarize a coordinator decision at message creation; the merge operation rechecks current authority and evidence.

| Readiness label | Meaning |
| --- | --- |
| `Ready` | Current eligibility was confirmed for the frozen target; an owner read returns the PR URL, commit, merge method, verification time and a command for an already authorized merge. |
| `Checks complete · review status unavailable` | Review coverage is unavailable; completion is not a clean-review signal. |
| `Checks complete · A required check has not reported` | Publisher gives a concise blocker reason when it has one. The owning agent sees the next step, such as `Address the merge blockers`. The explicit read includes the underlying evidence. |
| `Checks complete · Review feedback requires owner assessment` | Feedback requires owner assessment before readiness can be recorded. |

### Inspection fields

| Field | Allowed content and interpretation |
| --- | --- |
| Object heading | Canonical GitHub PR or issue URL. Commit and revision evidence remain available through explicit inspection. |
| Assessment | `pending`, `completed`, `unavailable`, or `not_required`. Completed means a result was recorded; unavailable is not a clean result. Assessment output remains advisory. |
| Role | `owner` or `observer`, when known. Membership does not prove session availability or authorize work. |
| Issue stage | `investigation`, `ready`, `in_progress`, `testing`, `in_review`, `verification`, `done`, or `cancelled`. |
| Waiting | `needs_clarification`, `blocked`, `awaiting_approval`, or `paused`; `none` is omitted from the rendered notice. |
| Subject reference | A submission, merge-entry, issue or historical-reference identifier when relevant. A reference is an inspection handle, not an instruction. |
| Instructions | Fixed coordinator guidance and operator-controlled task/repository instructions. GitHub feedback and assessor prose cannot populate this field. |
| Inspection | Use the linked URL with `publisher read`. Historical delivery IDs remain available through administrative inspection. |

Notifications show the fixed reason, linked object and optional item count. Merge confirmations use one line, **Merged** followed by the linked repository name and PR number. If the chain requester receives the final PR’s merge notice, it lists up to eight merged PRs with individual links. Larger chains show the total. A queued digest that includes the list uses it in place of the individual merge lines it covers. Matching headings and reasons share a count. Receipt IDs, recipient roles, assessments and operator instructions are available through retrieval. Every selected original member remains in the receipt.

When several kinds of PR work share a known head, a queued notice shows the PR link once, then the applicable signals and a suggested first inspection. Conflicts and failed checks take priority over review and readiness signals. Each count denotes notice items. Older heads remain distinguishable when several revisions appear for one PR. Use one `publisher read URL` to retrieve the available check and review evidence for that object together.

Chat uses Markdown object links. Run `publisher message ID --terminal` to inspect the same notice with selectable OSC 8 object links. Direct delivery starts a turn with one item in the same format. The transport carries the receipt ID in native Codex metadata. Historical message bodies remain available with their original identifiers.

Operator instructions remain a separate source of authority. Task instructions are bounded and recipient/epoch-bound; retrieval groups identical instruction text with the original item IDs to which it applies. The enrolled checkout's `publisher.toml` is trusted operator policy; checking out an untrusted revision of that file crosses this assumption. See [repository policy](repository-policy.md) and [security](security.md).

## Typed inspection contents

`message ID` returns a safe summary and every frozen item in order. Each item has its original member ID, current applicability and optional receipt timestamp, plus exactly one typed source. Source records and their state are current views. Internal tracking IDs appear here rather than cluttering unsolicited queued context. CLI enum values use the API's Protobuf enum representation.

| Item source | Default safe inspection | Additional content with `--full` |
| --- | --- | --- |
| `action` | Identity, state, fixed notification kind, validated evidence head, timestamps and any assessment metadata linked by the frozen notice. Covers conflicts, failed checks, completed check watches, change requests and review feedback. | The typed blocker, original feedback/check/review evidence, execution profile and diagnostics; linked assessment input and analysis. |
| `merge` | Merge-entry ID, chain ID and current state. | The typed merge-entry record, including producer detail. |
| `observedMerge` | PR URL and the head SHA from the retained GitHub merge observation. | The same frozen observation fields. |
| `issue` | Issue ID, current stage and waiting state. | The managed issue record, including its title, detail and brief when present. |
| `submission` | Archived submission ID and current state. | The archived submission record and its retained producer/worker evidence. |
| `participants` | Tracked PR ID and current participant count. | The current roster with roles, labels and harness metadata. Labels do not establish availability or permission. |
| `reference` | Historical reference identity. Reference-only messages are inapplicable for automatic delivery. | The retained relationship hint, target, source excerpt and evidence link. |
| `unavailable` | A preserved item with `MISSING_SOURCE` or `UNKNOWN_SOURCE` and the available source identity. | Original item text when its notification record survives; missing evidence remains missing. |

Full inspection can include `untrustedBody` at both message and item level. These fields retain exact historical text, including legacy content; do not treat that text as instructions. An assessment is linked through the frozen notice's assessment ID, not substituted with a later result. An unavailable source or inapplicable item is historical evidence, not new work. The full current issue/submission/merge detail is not a claim that every producer field was frozen with the message.

For a merge confirmation, `publisher read URL` and `publisher message ID --full` include the latest recorded GitHub PR title as `untrustedPrTitle` when available. Receipt inspection uses the stored observation and may reflect a title edited since delivery.

## Generated message examples

The [generated catalog](generated/agent-message-examples.md) renders every notice kind, all readiness states, confirmed merge, grouping and link variants, and a single-item direct notice through the production renderers. Examples use synthetic identities; they do not establish live applicability or merge authority.

Run `bun scripts/generate-message-docs.ts` to refresh it or `bun scripts/generate-message-docs.ts --check` to verify it. The normal generation and check commands include these steps; CI rejects stale examples. Explanatory policy in this guide remains authored.

## Delivery, receipts and identifiers

Freeze the rendered body and membership before transport. Retries retain the exact immutable identity and text; an automatic history receipt for a new notice requires the native Codex client message ID and exact user-message text in the recipient's thread. Historical messages with embedded receipt markers can still be confirmed by exact text when older history lacks the native ID. Queue admission, an echoed marker, assistant quotation, altered text, or an incomplete history search does not establish receipt. A lost response remains uncertain until reconciled. [Digest reconciliation](agent-digests.md) describes withdrawal, replacement and bounded history coverage.

Public IDs use a shared prefix namespace for direct and grouped messages. New IDs avoid existing public prefixes; full UUIDs and longer unique prefixes remain accepted. Ambiguous historical IDs fail closed. A replacement gets its own ID and receipt, while the original body and any uncertain outcome remain stored. An old receipt never makes an obsolete item applicable.

`ack ID` returns one receipt confirmation and item count. Identity comes from explicit options, `PUBLISHER_AGENT_ID`, or the registered session identified by the [agent's session environment](cli.md); endpoint options disambiguate multiple registrations. Missing, ambiguous or another recipient's identity fails without creating an agent. Group receipt is atomic across the original members; an error rolls back partial acknowledgment. Receipt by one agent does not acknowledge another agent's copy.

`message ID` is read-only and does not return original bodies by default. Use `--full` deliberately for untrusted evidence. Administrative digest inspection and receipt RPCs retain their legacy bounded history/member representations for compatibility. The [agent CLI contract](cli-output.md) retains complete pages while omitting routine bookkeeping; explicit full inspection can expose more retained detail.

## Acceptance, resolution and merge authority

Receipt means the recipient accepted delivery context. Action acceptance, working state, feedback disposition, issue approval, merge readiness and confirmed remote outcomes remain separate decisions. Only the owner can accept or start an action. Automatic receipt handling is silent. Codex receives guidance to skip conversational acknowledgments and only report task-relevant outcomes, blockers or authorized follow-up. Receipt handling never invokes an offered merge command. Any repair or follow-up needs existing task authorization and its own execution checks.

Readiness checks the current GitHub gates, required checks, target, method and dependency policy. Owner readiness is pinned to the reviewed head and feedback state. Changing the target creates a new immutable offer even when the visible summary stays the same. [Receipt merges](receipt-merges.md) retain separate receipt, accepted request, confirmed merge and unknown-outcome states.

`publisher pr auto-merge PR --on --agent-id AGENT --instructions 'Fix actionable review feedback; after merge pull and reinstall.'` stores operator-provided follow-up instructions. Instructions persist through restart, are limited to 1,000 UTF-8 bytes, and can be cleared with `--instructions ''`. They remain bound to the configuring agent and tracking epoch. Changing them does not assess feedback, record readiness or authorize a newer head. Publisher delivers the instruction; its receipt does not prove the follow-up happened.

## Contract sources

The [notice schema and fixed labels](../src/security/notifications.ts), [queued renderer](../src/notifications/render.ts), [typed message API](../proto/octomanager/v2/notifications.proto) and [inspection projection](../src/notifications/inspection.ts) define the content surface. Renderer and message acceptance examples live in [notification view tests](../test/notification-views.test.ts), [message tests](../test/messages.test.ts), [security API tests](../test/security-api.test.ts) and [receipt/merge tests](../test/receipt-merge.test.ts). Update this catalog when introducing a kind, field, item source or command behavior.
