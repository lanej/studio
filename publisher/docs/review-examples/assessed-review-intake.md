Publisher checks the saved description before requesting independent review. Producer reviews the Git revisions the author assessed, so the description can still be edited while the review is queued.

| What happens while queued | What Producer does |
| --- | --- |
| The author edits the description | Reviews the same pinned code |
| The PR head, target, or comparison base changes | Rejects the stale request |
| The author reruns preflight and submits a fresh request | Checks the newly pinned revisions before reviewing |

<!-- review:decision -->

<!-- review:evidence compatibility -->

<!-- review:answer receipt -->

Studio opts in through its review policy. Older clients can still create drafts with the existing publication contract. Assessed reviews require updated versions of Publisher and Producer.

<!-- review:evidence recovery -->

> [!WARNING]
> The rollout decision is whether both tools can be upgraded together. If Producer needs to roll back against the same review database, let pending assessed requests finish first. An older worker can read those requests without recognizing their snapshot pins.
