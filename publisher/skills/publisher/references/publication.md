# Publish a caller-written PR

Read the repository's PR instructions and template. In an initialized checkout, `publisher pr instructions` prints the configured writing guidance. For an authorized first-time setup, `publisher pr init` installs the local publication contract and preserves existing authored templates and review-intake policies. For a new review policy, initialization seeds detected evidence contracts, including desktop and mobile screenshot coverage for web UI. Customize the defaults if needed and commit the policy when the repository is ready to enforce it; pass `--no-review-intake` to skip seeding. Use `publisher skill review` when the PR needs a pinned assessment or description preflight.

Write and validate the title and Markdown before publication. Replace the placeholders with your draft and the full SHA of the pushed head.

```sh
publisher pr validate --title 'feat: describe the outcome' --body-file description.md
publisher pr publish --title 'feat: describe the outcome' --body-file description.md --expected-head SHA --draft --request-id REQUEST_ID
publisher publication show RECEIPT_ID
```

Use the returned `id` as `RECEIPT_ID`. If the original reply is lost, recover the receipt by repeating the identical publish request with the same `REQUEST_ID`. A pending receipt records local acceptance. Inspect it for the GitHub URL or failure before retrying. For an uncertain result, use `publisher publication retry RECEIPT_ID` to reconcile the same submission. Verify the saved title, rendered description, head and base, and any evidence links. If tracking is pending, confirm enrollment on the receipt. Once tracking is active, do not poll for events separately. Publisher will notify the owner of actionable results.
