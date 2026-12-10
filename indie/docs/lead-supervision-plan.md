# Studio lead supervision plan

The first implementation slice builds on [PR #84](https://github.com/lanej/studio/pull/84). It binds a supervision goal at approval, wakes the lead on confirmed execution evidence, and displays progress and retained completion receipts through `/goal`. The live Codex acceptance reviews the requirement outcomes and a named prerequisite, then follows both beads through integration with the supervision view open. Direct-dependent holds, restart and ratification coverage, and reconciliation against a bead reopened after completion remain part of the plan below.

Approving an execution graph starts a supervision goal for that handoff. The operator sees the goal status as Studio queues the approved beads, and the lead takes over when the handoff is confirmed. The lead resolves issues from decisions already made, brings consequential changes back for ratification, and reports completion from verification and delivery receipts. The operator works with bead titles and IDs throughout.

## Requirements

| ID | Outcome | Acceptance |
| --- | --- | --- |
| R1 | Review the graph in Pi before handing it off. | The lead shows bead scope, dependencies, acceptance checks, and delivery. Esc leaves Beads and goal state untouched. Approval of the exact reviewed revision creates one supervision goal and queues the root and children once. A lost reply or restart preserves the same goal and handoff identity. |
| R2 | Start supervision automatically and follow approved work. | Confirmed handoff moves the goal into Supervising and triggers the initial lead turn when the bound session is idle. A retained worker decision or settled attempt makes the lead eligible once per receipt. Refreshes, duplicate notices, and unrelated handoffs leave the dispatch count unchanged. A busy or closed lead reconciles pending evidence when it becomes available. |
| R3 | Continue safe work and surface decisions that require the operator. | When a prerequisite parks on a changed assumption, the lead can hold an eligible direct dependent and let independent work continue. If the dependent was claimed first, show the conflict without changing the claimed bead. Show one evidence-backed recommendation tied to the current bead revision on a successful hold. Ratification or an edited proposal uses the existing guarded amendment. Dismissal keeps the hold. |
| R4 | Finish with evidence or show the blocker. | The lead reports the approved graph complete only after the required verification and delivery receipts reconcile. Pending or uncertain work remains visible with the affected bead, known evidence, and next decision or action. |

## Ownership and approval

Reuse Pi’s plan-mode interaction within the Studio lead. **/socrates** or **/plan-draft** starts planning, and **/plan** remains the graph inspector. Escape returns to the planning conversation with the proposal intact. The pinned Pi package includes a plan-mode extension example whose toggle, read-only exploration, and progress presentation can inform the adapter. Studio owns the saved specification and dependency graph, and **/plan-approve** remains the authority for creating beads. It binds the displayed specification, graph, project target, and global profile. The approval screen tells the operator that confirming will also start supervision. Reconcile a lost response using the existing deterministic handoff identity and atomic batch. A changed fingerprint requires a new review. During planning, the lead can update the local proposal while writes to source files, Beads, and execution state stay outside the planning tool surface. Worker sessions continue to operate against their admitted bead briefs. [Current discovery and handoff](../RUNTIME.md#discovery-and-approval)

The runtime continues scheduling, fencing attempts, verifying changes, and reconciling delivery. Beads remains authoritative for bead revisions, claims, and dependency readiness. The lead may attach context to an unclaimed bead from settled decisions, send an answer already supported by the conversation, or retry an eligible parked attempt after the runtime proves the prior writer is gone. These actions use the existing guards and respect an operator stop. A scope, delivery, or dependency change requires a linked revision. The pilot holds only an open, unclaimed direct dependent in the same approved handoff, using the retained decision from its parked prerequisite. A claim that wins the hold race produces an operator-visible conflict.

Bind a proposed acceptance-criterion replacement to the handoff, the held bead’s revision, and the source decision’s identity and revision. Confirm all three before applying the change and releasing the hold. A mismatch requires a fresh review. Dismissal retains the hold. Resume through **/plan-amend BEAD**, which also offers the existing **Release unchanged** action. [Recovery and amendment contracts](../RUNTIME.md#recover-a-handed-off-plan)

## Cold supervision model context

When the approved handoff enters supervision, the model sees the current supervision notice (or current operator turn) and subsequent tool replies, not the prior discovery/planning conversation. This is **context filtering**, not transcript deletion: the operator's session history remains available to inspect.

Before taking action the supervisor must read the accepted scope, requirements, decisions, approved plan and current receipts from the persisted discovery store and Beads via `recover_socrates_work`. These currently live in SQLite and Beads, not yet in committed repository-native `spec/` files. [Socrates #2](https://github.com/lanej/socrates/issues/2) tracks that publication contract and the cold-start test against repository-owned knowledge.

A stale notice cannot gain recovery authority, even if its own message remains visible to the model. A missing or inconsistent approved record is a blocker rather than license to fill the gap from conversational memory.

## Supervision lifecycle

```mermaid
stateDiagram-v2
    [*] --> Planning
    Planning --> Review: Inspect the execution graph
    Review --> Planning: Revise or dismiss
    Review --> Queuing: Approve the revision and start the goal
    Queuing --> Queuing: Reconcile the existing handoff when its outcome is uncertain
    Queuing --> Supervising: Confirm the approved Beads graph
    Supervising --> Supervising: Observe progress or apply an authorized correction
    Supervising --> DecisionNeeded: Hold the affected queued bead
    DecisionNeeded --> DecisionNeeded: Dismiss or receive stale evidence
    DecisionNeeded --> Supervising: Ratify the current proposal and confirm the release
    Supervising --> Complete: Verification and delivery receipts reconcile
```

Persist goal intent with the approved handoff and use that handoff’s identity to recover the same goal on retry or restart. The goal becomes visible as **Queuing** immediately after approval, with any outstanding handoff blocker or uncertainty shown in status. A confirmed Beads graph moves the goal to **Supervising** and makes its initial turn eligible. **/goal** opens the status of the selected handoff, including progress, a pending decision, or the completion evidence. Repeated inspection leaves the current goal and dispatch count intact.

After the initial handoff wakeup, the pilot wakes the lead on a newly retained worker decision or a settled attempt with a new receipt. A refresh or a duplicate receipt leaves the dispatch identity unchanged. Key it by handoff ID, bead ID, and source receipt or revision. Bind one consumer to the selected discovery and lead session. Persist pending delivery before dispatch and reconcile against a retained turn receipt on resume. Keep it pending while the bound lead is busy or closed. If delivery can neither be confirmed nor ruled out after restart, show that uncertainty and suppress automatic replay. The pilot uses the existing lead session when it is open and idle.

Closure comes from the runtime’s accepted result for each bead in the approved graph and its current criterion. Match verification and independent review to that result. A manual verification route needs recorded review evidence against the criterion. Local delivery needs retained integration. PR delivery needs the required exact-head review and merge outcome and confirmed integration. Where the approved policy requires manual merge, show pending consent as the blocker. Missing, stale, or unavailable receipts keep completion unresolved and show the affected bead and next action.

## Implementation sequence

| Step | Depends on | Work and evidence |
| --- | --- | --- |
| P1 · Pi planning entry | — | Inspect the pinned Pi extension against Studio’s current command and tool gates. Reuse its interaction where compatible and keep Studio’s saved graph as the sole planning record. In a real Pi terminal, verify zero goal, Beads, and execution writes during planning, after Escape, and after stale approval. Inject a committed write with a lost reply, then verify the authoritative bead IDs and dependency edges match the reviewed graph exactly. Covers R1. |
| P2 · Goal activation and wakeup | P1 | Bind one supervision goal to approval and project retained runtime transitions for that handoff. Verify that approval alone progresses from Queuing to Supervising, that uncertain handoffs wait for confirmation, and that restarting during either state restores the same goal. Persist and reconcile the wakeup identity. Check dispatch counts for duplicates, unrelated work, busy or closed sessions, and restart before dispatch or after acceptance with the acknowledgment missing. Covers R2. |
| P3 · Worker evidence and ratification | P2 | Route a prerequisite’s retained finding through the existing queued-bead hold and amendment path. Show current criteria, the proposed change, the source evidence, and the model’s recommendation. Race claim against hold and newer evidence against ratification. Verify the authoritative revision, dismissal and resume, independent progress, an in-scope correction without another prompt, and a scope change that leaves the approved graph intact. Covers R3. |
| P4 · Verified closure | P3 | Reconcile bead outcomes with verification and delivery receipts, then show one completion summary or the remaining blocker. Exercise local and PR delivery with a superseded result, a submitted-only PR, and an unavailable receipt store. Supply matching evidence and verify one durable completion across reopen. Covers R4. |

The planned ratification scenario uses three beads. The operator approves the graph once and immediately sees its supervision goal in Queuing. Confirmed handoff starts supervision from the same session. One prerequisite reports a changed assumption, its dependent is held, and an independent bead can continue. The operator sees one recommendation and ratifies an edited criterion. The same dependent resumes under the revised criterion. Duplicate notices and a restart must preserve the single hold, the single confirmed change, and the operator’s saved decision. The lead reports completion after all three outcomes reconcile. Repeat the handoff against a stale revision and the closure with a missing receipt to prove the negative cases.
