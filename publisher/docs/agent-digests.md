# Queued agent digests

Queue reconciliation runs only when an agent has applicable unread messages, a live digest, pending digest cleanup, or historical inbox messages outside digest membership that may still have legacy queue entries. Successful idle legacy cleanup is reinspected once per minute to catch late native admission; local membership, receipt, applicability, or transport changes can trigger an earlier inspection. Repeated transient failures retain their first error event and retry with delays of 5, 10, 20, 40, and at most 60 seconds. Error events include the agent identity and actual rejection. Sessions with no inbox or digest work are not polled.

A Codex rejection explicitly identifying the requested session as archived uses a fifteen-minute retry instead. A validated versioned record in `settings`, keyed by agent, preserves the deadline and diagnostic across coordinator restarts. It contains a bounded hash of recipient identity, selected transport and reconciliation inputs rather than message or presentation text. Changed work, receipt state, recipient identity or endpoint settings permits an earlier inspection; unarchiving without another observed change is discovered by the bounded retry. Publisher never unarchives a session automatically or treats archive status as evidence of delivery or cancellation. Unconfirmed queue entries and receipt cleanup remain pending. Recovery clears the retry record while retaining historical error events. Coordinators without a retry record inspect normally; no public API or database schema version changes.

Queue reconciliation permits up to four recipients at once and serializes all work for each recipient. Applicable unread notices take priority over idle history cleanup. A wake can discover new work while another recipient is waiting on its queue; shutdown closes active transports and drains their work before closing storage.

Queue-mode Codex endpoints receive one pending digest per agent. PR feedback and optional submission callbacks share this delivery path; publication remains opt-in. Individual inbox messages and their evidence remain immutable. The digest groups current applicable unread items by PR. When checks, feedback or readiness signals share a known head, it shows one linked line and the highest-priority inspection while retaining each typed item. Per-action and per-assessment identifiers remain available through explicit typed inspection. Each revision fits 20 items and 6,000 UTF-8 bytes; unread overflow advances after receipt.

Queued notices show linked PR or issue references, fixed reasons and optional item counts. Matching headings and reasons share a count; all original members remain independently tracked. The recipient's role is frozen in the delivery record. Later reassignment does not rewrite historical delivery evidence. Assessment, individual IDs and instructions remain available through retrieval rather than repeated in the notification. Grouping uses typed views, not stored prose.

Merge confirmations lead with **Merged** and link to the PR. Receipt inspection can distinguish an observed external merge from a merge matched to Publisher's confirmed operation and commit. A merge without origin evidence has the generic GitHub-confirmed inspection label. Frozen individual bodies, digest revisions and their receipts remain unchanged across renderer upgrades.

New merge-origin metadata is optional in stored safe notices, so existing notices remain readable without rewriting them. Older coordinators whose strict notice decoder does not recognize `mergeOrigin` cannot read newly created notices with that field; preserve a database backup when planning a downgrade across this format change.

## Replacement and cancellation

Publisher freezes a revision before transport access. When membership changes, it withdraws the old queue entry, requires `deleted: true`, rechecks current applicability, then admits the replacement with a fresh dispatch UUID. It does not use in-place queue updates. An empty digest is withdrawn without replacement. Queue withdrawal never acknowledges a notification or resolves an action.

A consumed entry (`deleted: false`), lost response or interrupted operation leaves an uncertain journal entry. Publisher first reconciles the native client message ID and exact user-message text in thread history. Historical bodies with embedded receipt markers remain eligible for exact-text recovery when the native ID is absent. A positive match receipts only that immutable revision; assistant echoes and copied markers do not count. Unconfirmed withdrawal blocks replacement, including across older terminal digests. If deletion took effect but its response was lost and no positive receipt exists, automatic delivery stays paused; inspect the digest and native queue before recording a manual receipt. Do not invent receipt merely to unblock delivery.

Cleanup retains its original socket independently of current endpoint settings. Changing or removing an endpoint cannot silently abandon a known queued digest. Direct-turn delivery resumes after pending old-queue cleanup. A missing endpoint never falls back to a different socket.

Publisher identifies managed entries by owning agent, persisted socket, full immutable dispatch UUID and exact body. Unrelated entries and observed client edits are preserved. Codex's delete API accepts only a queue ID, without an expected-body/version compare-and-swap: an external edit after inspection can race deletion. This is an upstream API limit. Publisher never interrupts a running turn; already delivered context cannot be withdrawn.

Queue inspection fails closed after 1,000 entries or invalid pagination. Receipt search examines at most 200 turns and preserves incomplete coverage as uncertainty. Unknown withdrawal outcomes prevent replacement even when bounded history contains no match. Admission without a pending entry or positive receipt can be retried only after complete inspection and no outstanding withdrawal; delivery remains at least once, not exactly-once agent execution.

## Durable data

SQLite schema 10 adds four tables within the existing coordinator database. Timestamps remain integer Unix milliseconds; local timezone conversion belongs to presentation. Opening schema 9 migrates transactionally; older coordinators reject schema 10. Preserve a database backup before downgrading.

| Record | Description and invariants |
| --- | --- |
| `agent_digests` | Mutable delivery envelope: full UUID, agent reference, pinned socket, enum state, current revision, cleanup-pending flag, deadlines and diagnostic. One nonterminal envelope per agent, enforced by a partial unique index. |
| `agent_digest_revisions` | Immutable `(digest_id, revision)` record containing a unique dispatch UUID, exact rendered body and ordered, unique canonical message IDs. New content creates another revision. |
| `agent_digest_receipts` | Immutable `(digest_id, revision)` receipt with agent and millisecond timestamp. A coordinator transaction receipts every member and the revision together; failure rolls all back. |
| `agent_digest_events` | Append-only operation journal: agent, optional digest, millisecond timestamp, kind and structured detail. Started, confirmed, uncertain and reconciled effects remain distinguishable. |

| State | Meaning |
| --- | --- |
| `ready` | A durable snapshot awaits queue admission. |
| `enqueueing` | Admission was journaled before the native request. |
| `queued` | Native admission or queue inspection confirmed a pending entry; receipt is outstanding. |
| `withdrawing` | Withdrawal was journaled before the native request. |
| `uncertain` | Acceptance, withdrawal or receipt cannot yet be established. |
| `unavailable` | Queue inspection/admission cannot currently start; the diagnostic and retry deadline remain visible. |
| `received` | An exact revision receipt was recorded; remaining members can form a new digest after cleanup. |
| `cancelled` | No applicable delivery remains on this transport. This is not a receipt or action resolution. |

The notification capability owns these records and transport reconciliation. Producers continue to own action applicability and immutable canonical messages; they delegate queue delivery rather than sending separately. Existing direct-turn behavior stays available. The API exposes inspection, listing and exact-revision receipt, without giving agents direct database access.

## Inspection and receipt

Agent-facing messages use one line per linked object and reason, optionally with an item count. Use the linked URL for explicit evidence inspection:

```sh
publisher read https://github.com/owner/repo/pull/42
```

`publisher message RECEIPT_ID` returns the generic message and every typed item as safe metadata. The same interface supports a one-item direct delivery. `--full` explicitly includes untrusted producer detail and original text; neither inspection mode acknowledges or resolves work. Individual tracking IDs stay out of the unsolicited digest. Receipt output confirms one ID and item count; full item inspection remains separate.

`ack` resolves `OCTO_MANAGER_AGENT_ID`, or the registered session identified by the [agent's session environment](cli.md). Explicit `--agent-id` overrides environment identity. Use `OCTO_MANAGER_ENDPOINT` or `--endpoint` when the same session has multiple registered endpoints. Missing, unknown or ambiguous identity fails; receipt never creates an agent. Each receipt ID resolves to one immutable dispatch, including after replacement or restart. An additive prefix index supports lookup without rewriting old records. New dispatches reserve historically unused eight-character prefixes; ambiguous older IDs require a longer prefix.

Administrative inspection exposes the internal envelope and revision:

```sh
publisher messages list --agent-id AGENT_ID
publisher messages inspect DIGEST_ID --revision 2
octo-manager acknowledge-digest DIGEST_ID --revision 2 --agent-id AGENT_ID
```

Use `--state DIRECTORY` for an alternate coordinator. Short unique digest and receipt-agent prefixes are accepted; ambiguous prefixes fail. Agent-facing receipt commands use the opaque dispatch ID and infer the recipient. Inspection returns the selected immutable revision, revision numbers, receipts and the latest 100 journal events. The complete journal remains stored. `GetAgentDigest`, `ListAgentDigests` and `AcknowledgeAgentDigest` are generated Connect RPCs; receipt can require `expected_body` and returns each member's current applicability. Treat obsolete members as historical evidence, not new work.

Native history reconciliation records receipts silently, including on endpoints without hooks. The optional Codex hook still acknowledges historical digests with embedded markers. Queue-managed sessions receive new notices through the native queue. Hook recovery can supply unread notices during a queue inspection failure before any admission attempt, and manual inbox inspection remains available. Neither path accepts or resolves the underlying actions. There is no model call, new agent session, setting change or mandatory PR submission in this path.


`read URL` retrieves current applicable items and scoped operator instructions for the caller and the linked object. It records receipt for those items. The read result bypasses ordinary compact truncation and labels external content as untrusted. `message ID` remains read-only.

`ack ID` uses the generic message interface and prints one receipt confirmation and item count. The administrative digest receipt RPC retains its member summaries, applicability, PR/owner/role metadata and revision information. Agent compatibility commands preserve every returned member and complete identifiers; the non-agent presentation retains its existing bounds. Neither form echoes original bodies or the journal merely to acknowledge receipt. Use `message ID` for typed item inspection, `--full` deliberately for untrusted text, and administrative digest inspection for revision/journal history. See the [message content catalog](agent-messages.md).

PR listeners are described in [subscriptions](subscriptions.md). Participant roster updates share the existing per-agent digest and its withdraw-before-replace protocol, with separate receipt records for each recipient.

Merged PRs supersede actions opened before merge and withdraw their queued notifications; actionable review feedback first observed after closure creates a separate delivery that remains applicable after archival. Immutable check snapshots, messages and receipts remain available as history. Startup reconciles existing actions against cached merged observations without a GitHub request. Closed, unmerged PRs still deliver final check failures while draining.


A frozen revision can contain a validated merge target: PR, owner, tracking epoch, exact head, merge method, action, evidence-context and policy fingerprints. It is included only when the selected members contain one unambiguous owner Ready target. Changing that target creates another immutable dispatch even if the visible summary stays the same. [Receipt merges](receipt-merges.md) preserve separate receipt and merge outcomes; the public ID remains sufficient for either command.
