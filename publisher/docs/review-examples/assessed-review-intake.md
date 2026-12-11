Publisher checks the saved draft before requesting independent review. The request pins the revision and description the author assessed, so a draft edit while the request waits in the queue can’t silently change what Producer reviews.

| What happens while queued | What Producer does |
| --- | --- |
| The revision and description still match | Reviews the pinned code |
| Someone pushes a commit or edits the description | Rejects the stale request |
| The author reruns preflight and submits a fresh request | Checks the new snapshot before reviewing |

<!-- review:decision -->

<!-- review:evidence compatibility -->

<!-- review:answer receipt -->

Studio opts in through its review policy. Older clients can still create drafts with the existing publication contract. Assessed reviews require updated versions of Publisher and Producer.

<!-- review:evidence recovery -->

> [!WARNING]
> The rollout decision is whether both tools can be upgraded together. If Producer needs to roll back against the same review database, let pending assessed requests finish first. An older worker can read those requests without recognizing their snapshot pins.
