# Assess and request an independent PR review

Use the PR's actual target and head commits. The examples use `origin/main` and `HEAD`. Fetch missing commits before planning. The briefing pins the target, head, comparison base, and policy and returns a starter assessment and schema.

```sh
publisher pr plan --base origin/main --head HEAD > briefing.json
```

Inspect the pinned diff and relevant callers, contracts, and tests. Copy the briefing's `revision` into `assessment.json` and supply findings that match its `assessmentSchema`. Classify by behavior, reach, reversibility, and what the reviewer must decide. Cite committed lines and state unresolved questions. Generate a new briefing if either revision or its policy changes.

```sh
publisher pr plan --base origin/main --head HEAD --assessment assessment.json
publisher pr plan --base origin/main --head HEAD --assessment assessment.json --body-file description.md
```

Use the returned template, hidden markers, and word bounds. Lead with the outcome and why it matters. Place a required visual just after the opening and answer marked questions directly. Link code and tests where they support a claim. Fold machine-readable detail under a short summary. The fold label counts toward the word budget, and Mermaid diagrams and folded contents are excluded. Use `descriptionCheck` to fix preflight findings before saving the body on the draft.

For a triggered evidence contract, optional `publisher pr evidence --base origin/main --head HEAD --manifest FILE` (or `--producer viewrule --producer-input FILE`) validates and renders producer-supplied tables. Use the [producer interchange and Viewrule workflow](https://github.com/lanej/studio/blob/main/publisher/docs/pr-review-planning.md#evidence-producers). Check `remainingContracts`, add any manual evidence, then run the normal full-body preflight. The command never executes a producer or uploads images.

Independent review requires a tracked, accessible open GitHub PR (public or private, draft or ready for review) and a Producer review service. Start the service with `producer review serve --socket SOCKET` if authorized and needed. Pass the assessment when the target opts into `.publisher/review-intake.json`. Publisher checks the saved GitHub description at intake. Private code is sent to the configured reviewer model provider. Omit `--assessment` if the target has no intake policy.

```sh
publisher review request https://github.com/owner/repo/pull/42 --producer-socket SOCKET --request-id REQUEST_ID --assessment assessment.json
publisher review status REVIEW_ID --producer-socket SOCKET --full
```

Use a stable request ID to recover a lost response for the same PR. Use a fresh assessment and request ID for a changed revision. Check the completed review and its reviewed head. If authorized to post it, use `publisher review publish REVIEW_ID --producer-socket SOCKET` and verify the returned GitHub review link.
