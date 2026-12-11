Publisher groups merged PRs into one notice so the owner can scan the outcome and open any PR directly.

![Screenshot: Terminal preview showing linked merged PRs and a blocked PR](https://raw.githubusercontent.com/lanej/studio/9ff158a13ae823f610823e2f09b9586e2c4f0933/publisher/docs/images/notification-terminal.png)

<!-- review:answer receipt -->

Each PR number in the merged line is a separate link. A blocked PR keeps the reason and next action beside its link.

Larger chains show the total and keep a link to the last PR, which keeps the message usable when the list grows. [Terminal link and long-chain tests](https://github.com/lanej/studio/blob/9ff158a13ae823f610823e2f09b9586e2c4f0933/publisher/test/merge-notification-clarity.test.ts#L228).
