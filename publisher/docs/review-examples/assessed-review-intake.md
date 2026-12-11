Publisher checks the saved draft before requesting independent review, so Producer can review the same revision and description the author assessed.

```mermaid
flowchart LR
  Draft["Draft revision and description"] --> Publisher["Check the template"]
  Publisher --> Queue["Queue the reviewed snapshot"]
  Queue --> Producer{"Still matches?"}
  Producer -->|Yes| Review["Review pinned code"]
  Producer -->|No| Reassess["Request a fresh assessment"]
```

<!-- review:decision -->

<!-- review:evidence compatibility -->

Opted-in drafts use the assessed request. Older clients can still create drafts with the existing publication contract. Assessed review requires updated Publisher and Producer.

<!-- review:answer receipt -->

<!-- review:evidence recovery -->

Producer rejects drafts that change while queued. Run preflight again and submit a fresh request ID. Drain assessed requests before rolling back Producer against the same database.

<details>
<summary>Example stale-request diagnostic</summary>

```json
{"reason":"REVISION_UNAVAILABLE","summary":"The draft changed after assessment."}
```

</details>
