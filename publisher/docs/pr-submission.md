# PR submission

The calling agent writes the title and description. Publisher installs local writing guidance, validates declared format rules, accepts a durable request, and publishes the submitted draft. It does not generate, rewrite, or semantically judge the description. Publication runs without the Publisher daemon. Publisher enrolls the published PR by default when the caller has a supported Codex thread identity.

## Prepare and validate

Run `publisher pr init` in the repository. Publisher preserves existing templates and authored instructions, installs `.agents/skills/pr-description/SKILL.md`, and records the selected template and mechanical rules in `.publisher/pr-contract.json`. If several templates exist, choose one with `--template PATH`. Read that skill, the selected template, and the applicable repository contribution/development guidance before drafting.

Initialization also seeds a review-intake policy from bounded Git-index detection when none exists. Review the [contract cookbook and detection rules](review-contract-cookbook.md) and commit the policy only when ready to enforce it; use `--no-review-intake` to skip this step.

Optionally run `publisher pr init --derive` or `publisher pr guidance refresh` to derive concise advisory guidance from bounded repository signal files and recent merged PRs. Choose `--sample-remote origin|upstream` and at most 20 samples with `--sample-count N`. Derivation may invoke one model; validation and submission never do. Historical medians and proposed rules remain advisory in `.publisher/pr-style.json`; only rules explicitly configured in the active format contract block publication.

Start with outcome and why in prose. The [review planning pilot](pr-review-planning.md) uses a pinned local diff and caller-provided findings to suggest a description level and evidence. [Path-triggered evidence contracts](pr-review-planning.md#path-triggered-evidence-contracts) independently require UI, terminal, or benchmark evidence at review intake. [Studio’s PR evidence workflow](../../docs/pr-evidence.md) can add source-backed diagrams where they answer a review question.

Write a finished description file, then run:

```sh
publisher pr validate --title 'feat: explain the outcome' --body-file description.md
```

Validation is offline: it does not contact GitHub, create a receipt, or start a worker. Empty drafts, invalid title lines, unfilled Publisher template prompts, and violations of explicitly declared mechanical rules fail immediately with a short fix list. The agent owns factual accuracy, evidence, authorization, and semantic compliance with repository instructions. No separate drafting agent or process attestation is required.

Move the repository directory from `.octo` to `.publisher` before running init, validate, or publish. Check that the destination is free first. If both directories exist, reconcile their contents before removing the old directory. Existing receipts stay in the coordinator’s state directory. Init preserves existing PR drafting instructions. Update an authored `.agents/skills/pr-description/SKILL.md` to use the new path, or remove a stock generated copy and rerun init. Workstation hooks that discover `.octo/pr-contract.json` need the new path. Use `publisher pr publish` directly until those hooks have been updated.

## Submit and inspect

Commit and push the intended branch, then submit the exact finished draft when the user has authorized publication:

```sh
publisher pr publish --title 'feat: explain the outcome' --body-file description.md
publisher publication show REQUEST_ID
```

Invalid drafts exit nonzero before acceptance. A valid request is saved before Publisher returns a small pending receipt. Pending means accepted locally for publication; it does not mean GitHub accepted the PR. The short-lived publisher revalidates the contract and pushed revision, then records `published` with a URL, a known `failed` result, or `uncertain` when a remote effect cannot be confirmed.

Use `retry-submission REQUEST_ID` to retry pre-publication failures or reconcile an uncertain create. Reuse the existing receipt after a timeout rather than submitting another request. A hidden marker binds recovery to the frozen title, body, repository, head, and base; Publisher refuses to overwrite an unrelated PR. Purpose-only requests and legacy intent files receive migration guidance instead of starting analysis/writer jobs. Historical records remain inspectable.

The publisher uses `--thread-id SESSION` when supplied and falls back to `CODEX_THREAD_ID` for Codex. Use `--no-track` to opt out. For Pi, tracking requires `--track --harness pi --endpoint local --thread-id SESSION` with the actual Pi session UUID. Use `--expected-head SHA` to require the reviewed source commit before accepting the publication request. An unidentified or unsupported caller can still publish without tracking.

For a tracked submission, the receipt reports `tracking` as `pending`, `active`, or `unavailable` separately from publication state. A published PR stays published if enrollment fails. Retry the same receipt with `publisher publication retry ID` to enroll the existing PR with its saved owner identity. A PR already assigned to another session keeps that owner. Existing PR title and body revisions follow the same drafting and validation guidance, then use the review platform's update command and verify the saved result.

Inspect the published title, rendered body, head/base, links, and any included images before reporting publication as verified. Creating a PR does not authorize merging it.

## Programmatic publication

`publisher publication request` reads one binary Protobuf request from standard input and writes one binary receipt to standard output. The [schema](../proto/octomanager/v2/submissions.proto) supports submitting an exact-head draft for a local Pi session and looking up an existing receipt. Run it in the publishing checkout. A retry uses the same request ID and identical draft while its branch and publication contract still match. A known receipt can be inspected after the branch moves. The standalone process shares Publisher’s existing publication journal and can accept or inspect a request without the coordinator. A receipt carries separate publication and tracking states. Requests rejected before receipt return a nonzero exit and a diagnostic on standard error.

## Hook integration

The optional Codex submission hook translates supported standalone `gh pr create` commands to `publisher pr publish`, preserving the caller's completed title and body. It supplies actual session context for default tracking and never treats the draft as input to a separate writer. Unsupported flags and retired `gh-pr-create-from` calls return concise migration instructions.

Enable the hook with `make codex-octo-hook`, then review/trust it through the host's native Hooks interface. Run publication separately from pipelines, redirections, variable expansion, or compound commands. Installation preserves other hooks and native trust; it does not grant publication authority or contain arbitrary shell execution. Remove only this adapter with `python3 bin/codex-octo-submit --uninstall`.

## Active format contract

The active repository contract is a small JSON file. Omitted rules introduce no restrictions beyond basic draft validity. Required headings are ATX Markdown headings outside fenced code blocks; matching ignores case. Required text and title prefixes match literally. No rule evaluates the meaning or truth of the content.

```json
{
  "schemaVersion": 1,
  "template": ".github/pull_request_template.md",
  "title": { "maxLength": 72, "prefixes": ["feat:", "fix:"] },
  "body": { "requiredHeadings": ["Outcome"], "requiredText": [], "screenshotPaths": ["ui/", "public/index.html"] }
}
```

`body.screenshotPaths` lists exact repository-relative files and directory prefixes ending in `/`. When the PR diff touches a listed path, Publisher requires an embedded HTTPS image in the description. Fetch the base branch before validating locally. Publication rechecks the diff against the remote base and exact pushed head before creating the PR. Reviewers still verify that the image loads and depicts the final UI.

This example adds explicit restrictions; initialization does not infer them from history. Review proposed rules in `.publisher/pr-style.json` before adding any to the active contract. The generated skill is the concise entrypoint for the calling agent, and existing authored instructions retain authority.

New receipts live under the state directory's separate `publications` journal. They do not acquire the daemon ownership lock. `submissions` returns a bounded page and a `next` cursor, accepted through `--after`; `submissions --legacy` inspects historical records without loading their full snapshots or model transcripts. Legacy uncertain publications remain inspectable; retry-submission imports their frozen draft as a reconciliation-only receipt that cannot create another PR. No new legacy drafting jobs start. Both public and private repositories use the existing GitHub authentication.
