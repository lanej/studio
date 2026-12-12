# Assess readiness and merge an authorized PR

Run `publisher read https://github.com/owner/repo/pull/42` to inspect the tracked feedback, checks, and current offer. Confirm the live PR URL, target, head, and required checks. Address actionable feedback and verify that the review covers the current head. If the tracked evidence is stale, schedule `publisher pr refresh PR_URL` and wait for the matching observation.

The PR owner records their assessment with `publisher pr ready PR_URL --head SHA`. Use the actual registered session identity. Read the PR again for the exact-head offer. Check draft status, repository rules, mergeability, and approvals before requesting a merge.

With explicit merge authorization, use the merge command Publisher supplies for that PR and head. Treat a queued or uncertain result as pending and inspect its existing operation before retrying. Verify GitHub reports the PR merged and the merge commit is on the intended target branch. Check Publisher's reconciliation separately when it tracks the PR.
