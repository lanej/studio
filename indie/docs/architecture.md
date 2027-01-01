# Studio architecture

Studio organizes source by capability. Pi and CLI entrypoints compose the capabilities needed by each host. Following Pragmatic Hexagonal Architecture, the owning capability supplies the rules and state vocabulary, and its shell gathers facts, calls integrations, and records their outcomes. The [source layout](source-layout.md) documents each directory's purpose, dependency rules and the modules deliberately kept at the package root.

An ordinary Indie lead registers the [visual workspace](../lead/extensions/workspace.ts). The [layout and navigation rules](../visual-workspace/workspace.ts) apply the same revision checks to keyboard and model changes. The host keeps named images in memory for the active conversation branch. A split shares the live editor and its draft. Morris owns its sidebar, and the workspace measures the remaining width before choosing graphics or compact summaries. Focused overlays and drawers take precedence over workspace input. The model can dismiss the panel on request. Only the user can restore it. At an outer edge, the Zellij integration uses the existing session socket to check the originating terminal, focused tab and sole attached client twice before requesting a directional focus change. Local movement does not contact the server. The host retains control of typing, and model layout actions cannot request a Zellij focus change.

### Visual workspace updates

Use `show_insight` for a one-off finding. For a persistent chart, `workspace put` takes a stable ID, title, summary and a complete static SVG. The existing bounded SVG worker renders it before publication. Omit the ID on a follow-up to update the selection at submission. Supply a new ID with `placement: split` or `placement: new_tab` to keep the original. The model receives text and layout metadata. No image is appended to the transcript by a workspace update.

The [buffer store](../visual-workspace/buffers.ts) stages the chosen view and any new picker entries together, checks the full and compact PNGs and applies one revision. A failed render, invalid placement or stale revision leaves the previous display intact. After a conflict the model can inspect the revised selection. A trusted extension such as the [parcel example](../../examples/parcel-workspace/README.md) can subscribe to `indie:workspace` for a branch-bound host. Capture its revision before rendering and publish through that same handle. Model calls use the submission revision. Operator commands pass `"command"` to both `revision` and `update` so they cannot retarget an in-flight model edit.

Tree navigation parks up to three inactive workspaces by exact leaf ID. Returning to a parked tip restores the tabs, selection, images and hidden state, with keyboard control returned to the editor. An unvisited tip starts empty. Switching, forking or closing the conversation clears the in-memory history and invalidates outstanding renders. Use `/workspace latest` to pin an inline visualization verified against the current branch.

## Where to put code

| Change | Location and contract |
| --- | --- |
| A workflow rule or state transition | Put it in the owning capability. Supply the facts the rule needs, including timestamps for transitions that record them. [Specification assessment](../socrates/assessment.ts), [specification freeze](../socrates/freeze.ts), [execution admission](../execution/admission.ts) |
| A Pi command, tool or hook specific to a role | Put it in the receiving role's `extensions/` directory and register it explicitly from the host. Use a file for one adapter and a subdirectory when several files have distinct responsibilities within that adapter. [`lead/extensions/socrates.ts`](../lead/extensions/socrates.ts) |
| A host or provider operation | Keep the operation and its translation at the effect boundary. Use an interface when callers need substitution or isolation. Keep transaction-sensitive guards alongside the authoritative state. [Document hooks](../planning/document-hooks.ts), [inference reservation](../execution/store.ts) |
| A task-specific view or action | Keep display projection with the capability. Bind the panel to its configured task source, which reads Beads and Studio receipts independently and routes actions through execution guards. [Task panel](../tasks/panel.ts), [task source](../tasks/source.ts), [task presentation](../tasks/presentation.ts) |
| A terminal component shared across Studio capabilities | Put Studio-owned presentation in `components/`. Keep capability-specific panels and workflow decisions with their owning capability. [Pane framing and focus](../components/floating-pane.ts), [pane picker](../components/floating-pane-picker.ts) |
| A reusable terminal interaction or theme role | Use the shared Pi component API and the active Pi theme. Studio maps workflow state to display values and owns the resulting action. [Pi components](../vendor/pi-components/README.md), [extraction provenance](../EXTRACTION.md) |

Depend inward from the role adapter to capability contracts. Capability rules should be exercisable from supplied values. Make the effect contract explicit when a meaningful next action depends on the outcome. For example, retain launch intent, the process or pane receipt, and uncertainty about an unsettled writer through recovery. The supervisor owns scheduling, Beads owns readiness and claim state, the worktree manager owns checkout allocation, and Publisher owns PR publication and merge observations. [Runtime ownership and recovery](../RUNTIME.md#independent-ownership), [delivery](../RUNTIME.md#review-integration-and-delivery)

Post-handoff amendments use retained worker decisions or the lead’s contextual evidence. The lead attaches contextual evidence to unclaimed beads. A replacement acceptance criterion requires one reviewed revision and a retained receipt. The worker-decision flow can hold a bead for review. Execution validates the approved graph and uses Beads revision, status, and assignee guards to apply a hold or release. Beads records the amendment with the same write as its status change, so reopening the review can reconcile an uncertain response. [Walkthrough and state diagram](../RUNTIME.md#amend-a-queued-bead)

## Role extensions and host entrypoints

The role that receives the command or tool owns its Pi wiring. The file a host loads can compose more than one role. These are the current paths.

| Role or host | Loading and composition |
| --- | --- |
| Daily lead | Pi loads [`extension.ts`](../extension.ts) from the [package manifest](../package.json). Its [discovery adapter](../discovery/extension.ts) supplies the selected discovery, scoped to the canonical project and conversation branch, and registers the shared Morris controls. |
| Task-bound lead and worker | The [task launcher](../execution/interactive-launch.ts) explicitly loads [`worker-extension.ts`](../worker-extension.ts). A stored lead plan selects the [managed lead controls](../lead/extensions/managed.ts). Session startup verifies the binding before activating the lead tools, and invocation callbacks recheck the binding and authoritative task revision. The ordinary task-bound worker uses [submission wiring](../worker/extensions/submission.ts) and receives its other Pi package registrations from its Pi settings. |
| Producer CLI | [Producer](https://github.com/lanej/producer) uses Studio’s lead interface and provides a standalone runtime dashboard. [Studio's adapter](../integrations/producer.ts) checks the executable's protocol before approving a managed handoff and requests scheduling through it. Studio and Producer still share the runtime configuration, state schema, and supervisor fence. |
| RPC controller | The [supervisor](https://github.com/lanej/producer/blob/main/runtime/supervisor.ts) explicitly loads [`execution/host-extension.ts`](https://github.com/lanej/producer/blob/main/runtime/host-extension.ts) for an admitted attempt. The controller runs the execution workflow and reconciles its receipts. |
| Runtime workers | [`execution/worker.ts`](https://github.com/lanej/producer/blob/main/runtime/worker.ts) supplies scoped assignment tools. The [supervisor](https://github.com/lanej/producer/blob/main/runtime/supervisor.ts) owns control-host launch and fences; [terminal placement](https://github.com/lanej/producer/blob/main/runtime/worker-terminal.ts) owns the detached Zellij session when enabled. The unattended worker runs as an isolated child through [`delegation/runner.mjs`](../delegation/runner.mjs), which disables extension discovery. Retained interactive assignments still use their original [interactive host](https://github.com/lanej/producer/blob/main/runtime/interactive-host.ts). |
| Reviewer and explorer | The isolated runner and its callers supply role prompts and scoped tools. Runtime review uses committed snapshot tools and its review contract. Delegated review and exploration use the assigned snapshot. Future explicitly admitted Pi adapters follow the same role-local convention, such as `reviewer/extensions/`. [Runtime reviewer](https://github.com/lanej/producer/blob/main/runtime/review.ts), [delegation adapter](../lead/extensions/delegation.ts) |

Standalone plans store task reports in `localProgress` alongside the draft. The lead calls `update_plan_progress` against the current plan revision. The `/plan` drawer checks the displayed task before a manual change. Both paths update the discovery transactionally and refresh the same status view. Revising the draft retains reports only for unchanged tasks with unchanged prerequisites. Reports carry no approval or dispatch authority. Starting a Morris specification clears local reports, and Beads supplies status for approved work.

Legacy planning context uses the active, compaction-aware conversation for document evidence. A saved plan call returns a compact revision receipt; a visible successful full read or baseline supplies content. When the current revision differs, Indie delivers a delta against an exact visible base, or a full baseline if the base is absent. The current selection and progress are reported separately from document bodies. Use `read_planning_documents` for on-demand kind, task-key or revision-only reads. This projection does not replace the authoritative document store, revision guards or approval checks.

### Interactive delegation

The [delegation adapter](../model-tools/dialects/delegation.ts) selects the model family’s tool names and schemas when the lead starts or changes profile. Codex uses `spawn_agent`, `send_message`, `followup_task` and `list_agents`. Claude uses `Agent`, `SendMessage` and `ListAgents`. Other models use `spawn_agent`, `resume_agent` and `list_agents`. Each maps to the same specialist records. The host checks registration source and schema identity before admitting a tool. The configured profiles retain control of model selection and read-only access.

The [lead adapter](../lead/extensions/delegation.ts) validates the profile, reserves one of two slots, captures HEAD and persists the attempt before returning a background receipt. [Child execution](../delegation/execute.ts) serializes Stagehand checkout creation within the host because the manager rejects overlapping mutations. The children inspect their snapshots concurrently. The original allocation, uncertainty and archive guards apply through settlement. Morris research and non-TUI tools return the final receipt inline.

A lead message to an active specialist rechecks the profile and queues literal text through Pi steering. During allocation, the turn buffers messages until the child starts. The specialist view records a message when Pi delivers it. `send_message` leaves idle specialists asleep. `followup_task` and `SendMessage` can start another turn on the original session. Morris research only accepts a follow-up after settlement.

The [agent view](../lead/extensions/agents.ts) publishes the active count to the [shared footer](../lead/footer.ts). Each [specialist conversation](../delegation/view.ts) uses Pi’s user and assistant messages, tool renderers and Markdown editor. The footer identifies the selected specialist and pinned revision. Each conversation owns its draft while the lead session stays live. Renderers receive public text and snapshot results. The specialist retains its original read-only tools. The lead receives reports for its own tool calls. Direct operator follow-ups share the same specialist history and leave the lead idle. One pending follow-up can run after successful settlement. Cancellation restores it to the draft. Shutdown and branch navigation suppress late reports.

The list tools and searchable agent picker share a roster projected from retained records scoped to the lead branch and live activities. The roster reads metadata without opening child transcripts or calling a model. The original assignment is persisted with new records. The lead requests this inventory on demand, preserving the stable system prompt.

[Specialist lookup](../delegation/specialists.ts) checks the parent branch, session header, checkout owner and pinned revision. A short exclusive claim protects the transition from a settled record to an active attempt. Reopening the child with its native session file retains the role profile and read-only tools. A missing transcript or checkout cannot silently create a fresh specialist.

[Specialist context management](../delegation/context.ts) runs before the resumed prompt. It uses the lead’s cache-expiry and read-selection policies with the child model and history. Only entry IDs are needed to retain a warm projection. Reads are reproducible from the pinned tree. Idle compaction checks the remaining size on resume. The [shared status labels](../sessions/idle-status.ts) distinguish work on a timer from work that needs a new turn. Only the active view draws the specialist indicators.

### Shell output in the transcript

The model dialect adapters pass display intent to Pi’s existing Bash tool. Its local executor can attach a pseudoterminal to the final output descriptors while the shell retains its working directory, input transport, cancellation, and timeout handling. Pipe capture remains available for programmatic calls. Before output truncation, display calls decode terminal text styles into numeric ranges stored in tool result details. Pi uses the plain text for model content and structured output. Studio resolves the retained ranges against the active palette when drawing or replaying the shell card. Rows without native styling use the existing search and source renderer.

For large successful direct shell results, the daily lead records a content digest in the Pi branch and replaces only the model-visible text with a head and tail preview. The original result and call pairing stay in the transcript. Recovery checks the active branch and digest before returning a page of the original result. When Code Mode is available, after the first retained shell receipt is recorded or discovered on resume, its read-only `tools.studio_read_retained_output({entryId})` returns the complete verified text inside the script as `output`; the script should print only requested facts or exact excerpts. Both interfaces rely on the same branch-local receipt, reject edited or unverifiable results, and grant no filesystem or cross-session authority. Filter new shell commands at source when the predicate is known; use Code Mode for computations over complete inputs; query a retained result for follow-up facts without running the command again. Use explicit recovery when every original byte must be exposed.

### Prompt history

The [daily lead history adapter](../lead/extensions/history.ts) records interactive submissions from saved sessions through the [prompt history store](../sessions/prompt-history.ts). The SQLite store belongs to the Pi agent directory and shares recency across projects. Recall reads a fresh snapshot at the start of each browse. The history picker opens above the editor and uses the JavaScript port of fzf for ranking and match positions. Searches yield between bounded batches and cancel when superseded or dismissed. The composer keeps focus and routes picker keys to the attached view. A transient editor view renders the highlighted prompt and caret in the composer, while the filter appears above the matches. The live draft and its undo state stay intact until the operator accepts a result. The normal submit action sends the prompt.

### Morris through Pi

Morris is Indie’s problem-first discovery and planning workflow. Both leads expose `/morris` and `/morris-status`. The daily lead also offers `/discoveries` and `/morris-end` to select and detach saved discoveries.

The [Morris workspace](ui-composition.md#morris-workspace) uses Pi overlays for focused reviews and an attached drawer above the lead input for the work breakdown. The workspace shortcut toggles the live view so the same component retains its selection, scroll state, and pending interaction. Focus returns to the existing composer when the view hides. The workspace keeps the approval and question guards in their owning flows. Persistent status remains passive. [Workspace host](../components/workspace.ts)

Both leads call [`lead/extensions/socrates.ts`](../lead/extensions/socrates.ts). The daily adapter supplies discovery records, the selection command and document hooks. The managed adapter supplies the admitted attempt and Beads revision check. Both share the specification model and property assessments, with readiness checks selected for the current binding. [Discovery binding](../discovery/extension.ts), [managed binding](../lead/extensions/managed.ts)

```mermaid
flowchart LR
    Daily["Daily lead"] --> Discovery["Selected discovery"]
    Managed["Task-bound lead"] --> Attempt["Verified attempt and Beads revision"]
    Discovery --> Adapter["Morris Pi registration"]
    Attempt --> Adapter
    Adapter --> Rules["Specification and freeze decision"]
    Adapter --> View["Shared decision tool and view"]
    View --> Selector["Shared Pi selector and theme"]
```

The shared [decision tool](../decision/tool.ts) accepts free text or a choice with Markdown explanations, weighted trade-offs and an optional recommendation. The daily lead can ask a standalone question without creating a discovery. During Morris, the adapter requires a saved open decision, checks the binding and revision, and records the pending question before opening the [decision panel](../decision/panel.ts) in the full viewport. Hiding the workspace reveals the preserved composer and status layout. The panel flows options into as many rows as the terminal needs, then renders the selected explanation, trade-offs, and recommendation below a horizontal rule. Longer option labels wrap. Paging and the detail view expose content that extends beyond the viewport. Escape leaves a saved Morris question available to resume. A submitted Morris answer passes through binding and revision checks again before the optimistic state update records it. [Morris adapter](../lead/extensions/socrates.ts)

The daily and task-bound leads expose [User Approval](../lead/extensions/user-approval.ts) for one proposed action. Its [review panel](../decision/approval-panel.ts) shows the blocker, action and rationale. The tool returns approval, denial with optional operator notes, cancellation or unavailable UI. The proposed action still goes through its own tool and authority checks.

The Dotfiles design system authors shared semantic roles and native mappings. Indie bundles the [Sage Midnight Pi theme](../resources/sage-midnight.json) and its [semantic terminal palette](../resources/sage-terminal-ui.json). Producer loads the same theme for interactive workers. Dotfiles authors `tools/pi-components` and Studio consumes a pinned snapshot under [`vendor/pi-components`](../vendor/pi-components/). Studio's [task presentation](../tasks/presentation.ts) maps task status and worker assignments to terminal text and semantic theme roles for the inspector, sidebar and plan views. Follow [extraction provenance](../EXTRACTION.md) to update the snapshot and keep native focus, cancellation, wrapping and resize checks in scope.

Studio validates operator settings in [the shared config loader](../config.ts). The Pi extension resolves terminal theme overrides against a file-backed theme and applies the generated Pi theme to the interactive session. The Mermaid renderer receives its own appearance settings and includes them in custom artifact identities. Studio’s installer supplies the configured release limit to its guarded release-pruning operation. The supervised verifier and its controlling worker read the command deadline from the enrolled project. The controller allows additional time for fencing, sandbox setup, and cleanup.

#### Authoring a discovery in Markdown

Start a new private Markdown discovery with `/morris --markdown TITLE`. Morris writes `spec.md` and `plan.md` with ordinary file tools in the private Studio state directory under `drafts/<discovery-id>/`. Run `/morris-validate` to see the directory and validate the files after editing them in your editor. Morris calls `validate_morris_documents` with the snapshot revisions for any existing documents. The specification can stand alone until the plan exists. The same parser processes both authors’ edits.

For a native discovery selected with `/openspec`, OpenSpec supplies the artifact list and validates the change. Indie hashes the listed files and native configuration under the selected project, then stores path and digest metadata on the Pi branch. The model receives paths and observed changes and uses the ordinary file tools for artifact content. Native review still reads and validates the full change and owns the approval fingerprint. [OpenSpec adapter](../openspec/cli.ts)

During native refinement, the idle-trim projection can shorten a verified older full artifact read after prompt-cache expiry. A later full read must match the current OpenSpec digest. The projection keeps the older lines missing from the later read, including any rationale, and leaves the latest three operator turns, edit requests, and receipts intact. Pi keeps the exact original results and branch-local recovery references across resume and compaction. The projection grants no artifact or approval authority.

For example, write this in `spec.md`.

```markdown
# Carrier isolation

Restrict changes to assigned carriers.

## Scope

- Requests against the local queue

## Requirements

### Reject unauthorized changes

The application must reject changes outside the current grant.

**Acceptance**

- A UPS operator requesting a FedEx change receives 403 and queues nothing.

## Decisions

### Keep verification local

Exercise the local fixture only.

**Why** Live changes would notify subscribers.

**Pull requests** None

**Uncertainty** Provider permissions remain unverified.
```

Link the requirement from `plan.md`.

```markdown
# Local checks

Check grants at the application boundary.

## Tasks

### Enforce grants

Check the current grant before enqueueing.

**Covers** [Reject unauthorized changes](spec.md#reject-unauthorized-changes)

**Owns** `internal/api`

**Done when** Denied requests leave the queue empty.

**Verify** Request a FedEx change as a UPS operator and inspect the response and queue.
```

Use unique plain-text level-three headings. Links use GitHub heading fragments. Update incoming links when renaming a heading. Studio assigns requirement and decision IDs in document order. Append new decisions to preserve the existing decision history. Separate fields with blank lines. Use comma-separated Markdown links for multiple requirements and prerequisites, for example `**After** [Enforce grants](#enforce-grants)` in a later task. List owned paths in inline code without trailing slashes. Verification is prose. Use `**Hold** Yes` to defer work. An optional `**Worker** advanced high` overrides the standard worker and configured reasoning level (high if no profile is configured). Studio resolves delivery from the decision.

A decision defaults to `decided` and `resolved`. Use `**Basis** observed` or `assumed` to record another basis. Use `**Status** open` with the exact question in a bullet under `## Blocking questions`, or `accepted-uncertainty` to record an accepted risk. Preserve settled decisions. Mark a replaced decision `superseded` and put `**Supersedes** [Keep verification local](#keep-verification-local)` on its successor. Only the current delivery decision carries publication settings. Use `**Pull requests** per-bead` for all tasks or `selected` with `**Publish** [Enforce grants](plan.md#enforce-grants)` for specific tasks. Both require `**Merge** manual` or `project-policy`.

Validation stores the source and projection together. Invalid files remain on disk. Copydesk shows the last validated snapshot read-only for these discoveries. Edit the files directly. Existing structured drafts and managed attempts keep their original editor. A changed specification needs a fresh property assessment. Review and approval compare the validated source with the working files. Reopen a frozen specification with `/spec-reopen` before revising it. An approved handoff retains its snapshot even if the files change later.

## Core workflow contracts

For enrolled projects with guidance enabled, Indie requests a preview from Producer before handoff and returns the compact binding with the approved draft. `execution/guidance.ts` owns the binding, validation and Git retention contract. Producer owns selection, imports, per-session tools and receipts in `runtime/guidance/`. The handoff stores identifiers. The private controller reads the approved objects independently of the worker checkout, the integration base and the reviewed head. See [pinned project guidance](../RUNTIME.md#pinned-project-guidance).

Shell search previews classify each filename-prefixed source row independently when a command also prints status or other ordinary output. For GitHub Actions workflow matches, the result hook reads bounded source context and verifies the reported line before retaining its declared run language in tool-result details. The renderer consumes those retained hints without reading the current file or changing model-visible output. Missing, changed, ambiguous, or unsupported context keeps the file's ordinary syntax treatment. [Search rendering](../model-tools/search-renderer.ts), [source capture](../model-tools/search-syntax.ts), [workflow syntax](../code-intelligence/workflow-syntax.ts)

`LeadSpecification` records the decisions, evidence and accepted revision. `LeadDraft` describes proposed tasks, dependencies, owned paths, verification, delivery and worker assignments. Planning owns the draft schema, graph rules and digest. Morris offers a combined specification and execution review when runtime configuration is ready. A standalone freeze remains available. Pi displays the specification, obtains confirmation and rechecks the binding and revision. The handoff batch writes the approved specification on the Beads root and creates its children. A linked follow-up discovery can revise the spec after handoff. Inside the discovery or attempt store's transaction, Morris compares the current record with the specification and plan from when the review opened before applying the supplied approval time. [Specification](../socrates/spec.ts), [plan](../planning/plan.ts), [freeze decision](../socrates/freeze.ts)

After a successful turn settles, the daily discovery adapter uses the same readiness checks to offer native review. An unanswered question stays paused. A turn that saves progress and leaves gaps can trigger one internal continuation. The first post-freeze turn can retry the handoff blocker even if the model saves nothing. An unresolved blocker is reported and drives manual resume. The adapter only offers review, and the existing confirmation and revision guards authorize freeze or execution. [Discovery adapter](../discovery/extension.ts)

Plan approval is a separate transition. The discovery contract binds the displayed plan to its specification and revision, and the discovery store evaluates it in the existing transaction against the selected execution target. A placement change during review requires a fresh confirmation. The handoff checks the reviewed placement again before submitting graph creation. Execution persists a handoff intent and reconciles uncertain retries against the original task IDs before creating or recovering the Beads graph. The intent decoder accepts older records whose target, draft or worker snapshot is absent. [Discovery approval](../discovery/plan.ts), [execution target](../execution/target.ts), [handoff intent](../execution/handoff-model.ts), [runtime approval](../RUNTIME.md#discovery-and-approval)

An approved discovery binds a supervision goal to the approving Pi session in the same transaction as the handoff intent. Beads confirmation makes the first supervision turn eligible. The bound lead observes matching worker decisions and settled attempts, reserves a batch before dispatch, and reconciles delivery from the retained Pi session. If Pi leaves no retained notice, Studio retries the outstanding receipts when the owning session is idle. While the confirmed goal is selected and the runtime is enabled, both operator follow-ups and automatic turns use guarded recovery and read-only context. Handoff recovery reads task revisions and blockers through Producer’s `InspectTask` RPC. Indie uses the same RPC to check a held bead again immediately before releasing an amendment. Producer checks the enrolled Beads authority before reading the task, and Indie checks that the returned task belongs to the approved handoff. Returning to direct coding releases this role binding for new turns. Attendance governs whether supervision can ask the operator. `/goal` refreshes the selected graph in place, with blocking evidence first and verified integration receipts grouped separately. The approval overview names each dependency and resolves requirement IDs against the reviewed specification. Completion requires matching execution receipts for verification, independent review and integration. [Supervision](../discovery/supervision.ts)

The global `profile` in [`config.ts`](../config.ts) supplies model selections for all projects. Project configuration carries repository and Beads authority, not model preferences. [Handoff](../execution/handoff.ts) and [admission](https://github.com/lanej/producer/blob/main/runtime/supervisor.ts) bind the global settings by digest; execution receipts retain concrete role model selections for existing attempts. Legacy profile names are read only for retained bindings.

The daily lead's [personal memory adapter](../lead/extensions/personal-memory.ts) uses optional `profile.memory` for a separate provider, model and reasoning assignment. The adapter validates that assignment against Pi's model registry and uses the selected provider's credentials for a bounded direct request. Memory does not launch a worker and is excluded from the execution profile digest, so changing extraction settings does not invalidate task handoffs. The feature flag remains `personalMemory.enabled`; absent an explicit assignment, existing lead-model and model-only extraction settings retain their behavior. `/memory` reports the effective selection, current configuration problem, last request failure and cumulative background usage. Reported extraction usage also becomes a native Pi usage entry. The adapter captures the originating file and session ID before the request. It appends to the Pi session being resumed or reloaded, uses its live extension when active, or reopens the saved file when inactive. The native entry and the cross-session aggregate are independent accounting writes.

Execution yields retained blockers from the ordered attempts. Each blocker can supply its matching paths or whole-checkout scope. The supervisor stops at the first blocker, while the task inspector reads the matching paths for the attempt it displays. Runtime treats unspecified ownership as the whole checkout in the same project. The draft graph uses the same path comparison on the explicitly listed paths of tasks in the same wave. [Admission](../execution/admission.ts), [task projection](../tasks/model.ts), [draft graph](../planning/graph.ts)

Process observation helpers match a PID with its recorded start and probe process groups. The supervisor, allocation and recovery use those observations to keep unsettled writers fenced. Recovery treats missing identity as uncertainty. The execution store supplies the atomic inference reservation. [Process observations](../process.ts), [recovery](../execution/recovery.ts), [inference reservation](../execution/store.ts)

The installation lifecycle owns release retention and prunes only after configuration and the launcher switch succeed. The selected release counts toward the configured quota; live processes can retain older releases beyond it. Activation publishes the loaded package directory alongside its process identity so cleanup can protect running hosts independently of the selected launcher. Uncertain process use defers cleanup. [Installation lifecycle](../scripts/lifecycle.mjs), [activation contracts](../ACTIVATION.md)

Runtime status reads retained execution records through a read-only store and observes the supervisor's recorded process identity. The CLI summary and terminal dashboard group the same snapshot. Runtime worker and reviewer sessions write completed-response token usage to minute buckets in the runtime store. The dashboard links active tasks to Zellij panes using the recorded launch binding and live pane metadata. Link activation rechecks the host and pane before focusing or switching the caller’s session. The task preview presents the live Beads brief alongside retained execution and evidence. Edit, close, and delete recheck project enrollment and Studio ownership before sending the inspected revision to Beads. The editor saves changed fields in a single update and retains the draft if the save is refused. [Status snapshot](../execution/status.ts), [task preview](https://github.com/lanej/producer/blob/main/runtime/status-preview.ts), [Beads actions](../execution/status-beads.ts)

Runtime observation records Pi text, tool calls and results, and controller verification and review events by launch token. The Zellij worker pane and the dashboard's live and retained views use the same records and Pi's Markdown, tool card, user message, and editor components. The pane follows one launch. Closing it leaves the detached control host and its Pi session running. The control host establishes recording before checkout work and stops when recording fails. Attendance belongs to the attempt. Guidance belongs to the exact launch and Pi worker session displayed by the operator. The store checks the retained host identity before accepting input, and a guidance receipt moves to accepted when Pi starts the matching user message. A replacement worker cannot inherit queued input. [Recording and guidance](../execution/observation.ts), [Pi event adapter](https://github.com/lanej/producer/blob/main/runtime/observe-worker.ts), [Producer worker view](https://github.com/lanej/producer/blob/main/runtime/worker-view.ts)

The CLI can delete a bead with a settled unattended claim after checking process receipts and reserving deletion in the attempt store. A pending deletion blocks retry; uncertain responses retain the intent until the configured authority confirms the bead is absent. Confirmed deletion retires the local attempt without marking work successful or deleting its checkout and evidence. Beads owns dependency refusal; Studio never releases the claim into the ready queue or forces dependent deletion. The task preview retains its conservative ownership guard; use the explicit CLI command for settled claims.

The Pi host checks that the task panel still belongs to the current session and handoff. The task source matches the Beads project and URL against the configured enrollment and supplies the panel with task observations and scoped receipts. The panel owns focus, draft-safe reply input and interaction. Retry and answer requests go through the existing execution guards. [Pi binding](../extension.ts), [task source](../tasks/source.ts), [task panel](../tasks/panel.ts)

The task browser keeps each containment depth in a fixed three-column position. Deep trees can widen the tree pane while retaining at least 24 columns for the inspector. When the selected task still needs more space, every row shares one horizontal window, with a uniform ellipsis gutter marking clipped columns. Selection and resize keep the selected task and useful title text visible; ancestors and siblings are never shifted independently.

## Directory structure

The [daily lead cache-expiry adapter](../lead/extensions/idle-trim.ts) uses Pi's retained requests and cache-warming entries to admit a [request-only trim](../sessions/idle-trim.ts). It serves exact omitted text from the active transcript. The retained transcript remains the authority for Pi's native compaction and session navigation.

The [Studio language registry](../code-intelligence/languages/registry.ts) owns language IDs, names, filename rules, and independent Highlight.js and Tree-sitter declarations. [Resolution](../code-intelligence/languages/resolve.ts) is synchronous and carries the evidence used: the authored label, a verified embedded range, the filename, or a known interpreter on an observed first line. Diff, search, heredoc previews, expanded Markdown read detection, and structural edits use those IDs. Search rechecks a retained workflow hint against the displayed source row before applying it. Diff rendering can use a shebang when its numbered source contains line one. Edit admission uses the path available at entry.

Studio delegates lexical styling to Pi with the registered grammar and loads structural grammars as needed for edit observations. [Capability inspection](../code-intelligence/languages/inspect.ts) probes each declaration independently and reports a missing asset or load failure. Native Pi assistant Markdown, code fences (including fences in Studio's Markdown read wrapper), and Pi's source read renderer resolve and render languages inside Pi. They retain ownership of their background, wrapping and typography. UI consumers receive Studio language IDs or existing rendering results, leaving normalized semantic spans to a later migration.

The [syntax capture adapter](../acceptance/syntax-capture.md) exports native assistant code blocks and expanded successful read output for independent theme audits. It belongs to acceptance, uses the same Pi components and Studio read renderer composition as the host, and records the explicit source, theme, engine versions, and Studio revision. Its `native-component` receipt covers component rendering; installed terminal behavior remains the responsibility of the native host fixtures.

Use the [source layout](source-layout.md) as the directory reference. It distinguishes capability contracts and views, role adapters, shared terminal components, integration mechanics, package support, and the seven root module exceptions. Task-bound session execution uses `execution/interactive-*`; the supervised runtime retains its own store and phases. Shared verification, task and publication contracts are imported directly from their owning modules.

When moving a module, update the manifest and any affected path-based workflow selection. Trace both the importers and the explicit loaders. Run `bun run check` and the affected native fixture. For Morris, exercise the daily lead with `bun acceptance/terminal.ts --discovery-only` and the managed lead with `STUDIO_ACCEPTANCE_CASE=socrates bun run test:local`. For worker wiring, use the `accepted` and `interactive-dispatch` native cases. For runtime admission and recovery, run `bun run test:runtime-worker-native` with the fixture's Beads and Dolt paths. The native fixtures use isolated state and a controlled provider. [Acceptance setup](../acceptance/local-run.md), [runtime worker fixture](../acceptance/runtime-worker.ts)

Stagehand checkout allocation requests a full internal receipt for recovery. Finalizing a lead requires Stagehand 0.3.0 or newer before archival mutations, calls `finish PATH` as its recorded Pi owner and verifies the `removed` result and filesystem removal. Stagehand keeps protection when cleanup is blocked; the lead retains its archiving state for retry.
