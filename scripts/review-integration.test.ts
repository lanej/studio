import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { test } from "bun:test";
import { DiffSide, FindingSeverity } from "../producer/review-api/review_pb.ts";
import { startReviewService } from "../producer/reviews/service.ts";
import { producerClient } from "../publisher/src/review/cli.ts";
import { publishReview } from "../publisher/src/review/github-publication.ts";
import { ReviewPublicationStore } from "../publisher/src/review/publication-store.ts";
import type { GitHubReads } from "../publisher/src/github/reads.ts";

test("Publisher recovers a Producer review over its socket and reconciles GitHub publication once", async () => {
  const directory = mkdtempSync("/tmp/studio-review-");
  const socket = join(directory, "review.sock");
  const url = "https://github.com/owner/example/pull/42";
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const snapshot = { targetSha: base, headSha: head, diffBaseSha: base, bodySha256: "c".repeat(64) };
  let runs = 0;
  let posted: unknown;
  let posts = 0;
  const store = new ReviewPublicationStore(directory);
  const errors: unknown[] = [];
  const start = () =>
    startReviewService(
      socket,
      async (target, _signal, _directory, expected) => {
        assert.equal(target, url);
        assert.equal(expected?.headSha, head);
        assert.equal(expected?.targetSha, base);
        assert.equal(expected?.bodySha256, snapshot.bodySha256);
        runs++;
        return {
          reviewedHeadSha: head,
          reviewedBaseSha: base,
          summary: "One retained finding.",
          findings: [
            {
              findingId: "finding-1",
              severity: FindingSeverity.HIGH,
              title: "A changed condition accepts empty input",
              detail: "A blank submission bypasses validation.",
              location: { path: "validation.ts", side: DiffSide.HEAD, startLine: 1 },
            },
          ],
        };
      },
      (error) => errors.push(error),
    );
  let stop: (() => Promise<void>) | undefined;
  const pull = "repos/owner/example/pulls/42";
  const github: Pick<GitHubReads, "read" | "post"> = {
    async read(path) {
      if (path === pull)
        return { state: "open", draft: true, head: { sha: head }, base: { sha: base, repo: { private: false } } };
      if (path === "user") return { id: 902 };
      if (path === `repos/owner/example/compare/${base}...${head}?per_page=1`) {
        return {
          merge_base_commit: { sha: base },
          files: [{ filename: "validation.ts", patch: "@@ -1 +1 @@\n-requireInput(value);\n+accept(value);" }],
        };
      }
      if (path === `${pull}/reviews?per_page=100&page=1`) return [posted];
      throw new Error(`Unexpected GitHub read ${path}`);
    },
    async post(path, fields, _signal, beforeDispatch) {
      assert.equal(path, `${pull}/reviews`);
      assert.equal(fields["event"], "COMMENT");
      assert.equal(fields["commit_id"], head);
      const comments = fields["comments"];
      assert(Array.isArray(comments));
      assert.equal(comments.length, 1);
      assert.equal(comments[0]?.["path"], "validation.ts");
      assert.equal(comments[0]?.["line"], 1);
      beforeDispatch?.();
      posts++;
      posted = { id: 123, commit_id: head, state: "COMMENTED", user: { id: 902 }, body: fields["body"] };
      throw new Error("Response lost after GitHub recorded the review");
    },
  };
  try {
    stop = await start();
    const first = producerClient(socket);
    const request = { pullRequestUrl: url, requestId: "integration-request" };
    const { reviewId } = await first.submitAssessedReview({ ...request, snapshot });
    assert.equal((await first.submitAssessedReview({ ...request, snapshot })).reviewId, reviewId);
    let observed = (await first.getReview({ reviewId })).review;
    for (let attempt = 0; observed?.state.case !== "completed" && attempt < 25; attempt++) {
      await setTimeout(20);
      observed = (await first.getReview({ reviewId })).review;
    }
    assert.equal(observed?.state.case, "completed");
    await stop();
    stop = undefined;

    stop = await start();
    const second = producerClient(socket);
    assert.equal((await second.lookupReview(request)).reviewId, reviewId);
    assert.equal((await second.submitAssessedReview({ ...request, snapshot })).reviewId, reviewId);
    await assert.rejects(
      second.submitAssessedReview({ ...request, snapshot: { ...snapshot, bodySha256: "d".repeat(64) } }),
      /different snapshot/,
    );
    const { review } = await second.getReview({ reviewId });
    assert(review?.state.case === "completed");
    const completed = review.state.value;
    assert.equal(completed.reviewedHeadSha, head);
    assert.equal(completed.findings[0]?.findingId, "finding-1");
    assert.equal(runs, 1);
    await assert.rejects(publishReview(store, reviewId, url, completed, github), /unconfirmed/);
    assert.equal(await publishReview(store, reviewId, url, completed, github), `${url}#pullrequestreview-123`);
    assert.equal(posts, 1);
    assert.deepEqual(errors, []);
  } finally {
    try {
      await stop?.();
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }
});
