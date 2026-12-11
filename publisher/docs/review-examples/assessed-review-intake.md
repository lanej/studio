Publisher checks the saved draft before requesting independent review, so Producer can review the same revision and description the author assessed.

```mermaid
flowchart LR
  Draft["Draft revision and description"] --> Publisher["Check the template"]
  Publisher --> Queue["Queue the reviewed snapshot"]
  Queue --> Producer{"Still matches?"}
  Producer -->|Yes| Review["Review pinned code"]
  Producer -->|No| Reassess["Request a fresh assessment"]
```

## Review decision

Use the assessed request for opted-in drafts. Producer checks the snapshot before fetching code.

## Review questions

- **What happens if someone edits the draft while it is queued?** Producer rejects the stale request and asks for a fresh assessment.

## Compatibility

Older publication clients can still read the draft contract. Assessed review requests require an updated Producer.

## Recovery

After updating a stale draft, rerun preflight and submit a fresh request ID. Let assessed requests finish before rolling back Producer against the same database.

<details>
<summary>Example stale-request diagnostic</summary>

```json
{"reason":"REVISION_UNAVAILABLE","summary":"The draft changed after assessment."}
```

</details>
