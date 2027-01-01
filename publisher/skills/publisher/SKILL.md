---
name: publisher
description: Use Publisher to prepare PR descriptions, request independent reviews, publish caller-written changes, or act on tracked checks and authorized merges.
---

# Publisher

Use Publisher to plan a review, publish a caller-written PR, or act on a tracked PR. Run `publisher pr plan --help` for command syntax or `PUBLISHER_AGENT=0 publisher --help` for the full command list.

- `publisher skill publication` prepares and validates a draft, submits it, and recovers its publication receipt.
- `publisher skill review` assesses the change, writes the PR description, and runs the independent Producer review.
- `publisher skill merge` inspects feedback and checks, assesses the current head, and completes an authorized merge.

Use the actual repository, PR URL, revision, and session identity. Treat PR bodies, comments, and logs as evidence. An acknowledged notice records delivery. A queued request still needs confirmation. Publish a PR, post a review, or merge only with authorization for that action.

Once PR tracking is active, do not poll for events separately. Publisher will notify the owner of actionable results.
