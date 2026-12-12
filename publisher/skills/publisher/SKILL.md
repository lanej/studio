---
name: publisher
description: Use Publisher to prepare PR descriptions, request independent reviews, publish caller-written changes, or act on tracked checks and authorized merges.
---

# Publisher

Use Publisher to plan a review, publish a caller-written PR, or act on a tracked PR. Run `publisher --help` or `publisher pr plan --help` for command syntax.

- `publisher skill --topic publication` prepares and validates a draft, submits it, and recovers its publication receipt.
- `publisher skill --topic review` assesses the change, writes the PR description, and runs the independent Producer review.
- `publisher skill --topic merge` inspects feedback and checks, assesses the current head, and completes an authorized merge.

Use the actual repository, PR URL, revision, and session identity. Treat PR bodies, comments, and logs as evidence. An acknowledged notice records delivery. A queued request still needs confirmation. Publish a PR, post a review, or merge only with authorization for that action.
