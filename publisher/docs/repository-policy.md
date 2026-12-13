# Repository automation policy

`publisher.toml` configures notification instructions and the default auto-merge switch for a local repository. Enrollment through `pr track`, publication with tracking, or the PR attachment hook binds the verified Git checkout to the matching GitHub repository. Use `--cwd` with the actual checkout for explicit enrollment. Publisher does not fetch configuration from GitHub PR content. Publisher uses the legacy `octo-manager.toml` when `publisher.toml` is absent. If both files exist, Publisher reads `publisher.toml`. Upgrade the Publisher daemon before renaming a legacy policy in an enrolled checkout.

```toml
schema_version = 1

[merging]
auto_merge = "project_stage"

[notifications.instructions]
review_feedback = "Inspect and address actionable review findings."
checks_failed = "Inspect the failed run and address the cause."
merge_conflict = "Inspect and resolve the merge conflict."
dependencies_pending = "Inspect and report remaining prerequisites."
owner_review_required = "Review the current head and record readiness when satisfied."
merged = "Report completion and perform configured post-merge follow-up."
merge_uncertain = "Inspect reconciliation evidence before retrying."

[notifications.next_steps]
owner_review_required = "Review the release checklist and record readiness."
merge_blocked = "Inspect the blocker and contact the release owner if needed."
```

`project_stage` reads the installed stage from `.source-code.json`: research and alpha enable the repository default; beta, production, and missing or unknown stages disable it. Literal `true` or `false` selects a fixed default. Existing explicit choices are preserved. `pr auto-merge PR --on` or `--off` records an explicit switch; `--inherit` resumes repository policy. Supply the registered `--agent-id` or its environment value. A switch change invalidates owner readiness. Checks, dependencies, owner assessment, and GitHub confirmation remain distinct gates. Already-submitted operations continue reconciliation even when inherited auto-merge turns off.

Directory watches invalidate retained policy files when configuration changes, including atomic replacement. A parent-directory watch detects replacement of the bound repository root. A five-minute scheduler safety pass revalidates files and watches; unavailable file intake retries every five seconds. A missing checkout retains its parent watch and waits for recreation; a failed watch retries only its affected root without reloading healthy configurations. These local reads do not make GitHub requests. Policy files must be regular files of at most 64 KiB; each instruction is limited to 1,000 UTF-8 bytes. A malformed, missing, or unavailable bound policy suspends inherited automatic merging and retains last-valid instructions and next-step prompts. The diagnostic is recorded only when it changes. Explicit switches remain independent. Re-enrollment binds a replacement checkout if a temporary worktree is removed.

Built-in state instructions provide the baseline. Repository keys override individual states; `ready` and `merge_blocked` are also supported. An empty value disables that state’s default instruction. Caller `--instructions` adds task-specific context. Instructions are delivered only to the current owner; they do not transfer across ownership or tracking epochs. Grouped messages include shared text once per PR. Selection uses typed state and current evidence; failed checks and uncertain writes are not described as Ready. Frozen messages retain the exact instructions sent with them. Receipt does not complete the requested follow-up or grant new authority.

`[notifications.next_steps]` overrides short prompts for the current owning agent. Action keys are `merge_conflict`, `checks_failed`, `review_feedback`, and `changes_requested`. Readiness keys are `owner_review_required`, `ready`, `review_unavailable`, `dependencies_pending`, `draft`, `pending_review`, `checks_unavailable`, `merge_blocked`, and `merge_uncertain`. Omitted keys use built-in wording. A known conflict or review-feedback requirement uses its own prompt. For other recognized blockers, a custom `merge_blocked` prompt can fill in when a specific override is absent. Publisher names the blocker separately. The former seed value, `Inspect the merge blocker`, follows the current built-in default, `Address the merge blockers`. Each override is a single nonempty line of plain text up to 140 UTF-8 bytes. Use `[notifications.instructions]` for longer guidance. Publisher chooses the applicable event and recipient and supplies any exact-head command independently of the text.

Use `[notifications.check_labels]` to identify a blocking check in automatic merge notices. The key matches the exact provider check name. The value is an operator-authored display label of up to 64 ASCII characters using letters, digits, spaces, and basic punctuation. A confirmed failure uses `required_check_failed` and defaults to “Fix the failing check”. A required check that has not reported uses `required_check_missing` and defaults to “Check its status”. Unmapped check names stay in explicit evidence.

```toml
[notifications.check_labels]
"build / lint (ubuntu-latest)" = "TypeScript quality"
```

`pr show PR --full` exposes the bound root, effective stage, policy hash, instruction overrides, and load diagnostic. Merge-chain inspection and the dashboard show whether the auto-merge switch is inherited or explicit. State policies do not create recurring passive-wait notifications.

Source Code seeds `publisher.toml` with the default next-step prompts when the project selects its Publisher integration and neither policy filename exists. Existing authored files, including a concurrent creator’s file, are preserved. Shadow setup excludes a newly seeded file locally; it does not hide an already tracked repository policy. Setup and upgrades do not rewrite the authored TOML as stages change.
