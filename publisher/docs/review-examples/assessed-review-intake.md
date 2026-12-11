**Assessed review pins the Git revisions** so Producer reviews the code the author assessed. Publisher checks the saved description before queuing the review.

| What happens while queued | What Producer does |
| --- | --- |
| Description edit | Reviews the same pinned code |
| Changed head, target, or comparison base | Rejects the stale request |
| Fresh assessed request | Checks the newly pinned revisions before reviewing |

<!-- review:decision -->

<!-- review:evidence compatibility -->

<!-- review:answer receipt -->

**Upgrade Publisher and Producer together** before enabling assessed review in Studio’s policy. Older clients can still create drafts under the existing publication contract.

<!-- review:evidence recovery -->

> [!WARNING]
> **Drain assessed reviews** before rolling back Producer against the same review database. Older workers can read queued requests without enforcing their Git pins.
