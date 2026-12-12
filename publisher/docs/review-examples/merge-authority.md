**Merge approval stays tied to the reviewed commit** so a push after approval cannot merge code the owner never reviewed.

| State at execution | Publisher response |
| --- | --- |
| Owner, head, and gates still match | Submit a merge pinned to the reviewed head |
| A different agent presents the offer | Reject the request |
| A later push changes the head | Block the merge and wait for a fresh offer |
| GitHub loses the response | Retain the attempt for reconciliation |

<!-- review:decision -->

**Require a fresh owner decision** whenever the verified head changes. A queued request carries approval for one commit, even if GitHub reports that the newer commit could merge cleanly.

<!-- review:evidence boundary_test -->

**The receipt binds owner and head** before Publisher schedules a write. The [authority test rejects another recipient and a later push](https://github.com/lanej/studio/blob/90993cfe406a1f949e2323d7a7b10d4ac9488255/publisher/test/receipt-merge.test.ts#L415-L437).

<!-- review:answer receipt -->

**A new push invalidates the old offer** and blocks the merge. Review the new commit before using a fresh offer.

<!-- review:section failure_response -->

> [!WARNING]
> **Reconcile an uncertain merge by operation ID** before starting another attempt. Repeating the receipt retrieves the saved status. Run `publisher chain reconcile OPERATION_ID` to check GitHub, and treat the PR as merged once GitHub confirms the commit.
