**Completed reviews survive a Producer restart** so Publisher can recover the findings after a lost connection.

| Retry condition | Result |
| --- | --- |
| Same request ID and Git revisions | Producer returns the original review ID |
| An assessed RPC reuses the ID with different Git pins | Producer rejects the changed snapshot |
| GitHub recorded the review before disconnecting | Publisher finds the existing review |

<!-- review:evidence compatibility -->

**The request ID preserves the original review** across reconnects. A retry can recover the result with the same ID, including when the previous response was lost.

<!-- review:answer receipt -->

**Retry a lost response with the same ID** to recover the original review. Use a new ID to review a new head after a push. [The restart test recovers the result](https://github.com/lanej/studio/blob/90993cfe406a1f949e2323d7a7b10d4ac9488255/scripts/review-integration.test.ts#L97-L113) and verifies one GitHub review.
