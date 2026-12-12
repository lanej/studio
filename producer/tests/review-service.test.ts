import { createClient, Code } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { ReviewFailureReason, ReviewService } from "../review-api/review_pb.ts";
import { startReviewService } from "../reviews/service.ts";
import { configuredGuidelines } from "../reviews/reviewer.ts";

test("guidance configuration is repository-scoped", () => {
  expect(configuredGuidelines(["Example/Code=.github/review.md"]).get("example/code")).toBe(".github/review.md");
  expect(() => configuredGuidelines(["Example/Code=../review.md"])).toThrow("repository-relative");
  expect(() => configuredGuidelines(["Example/Code=a.md", "example/code=b.md"])).toThrow("at most one");
});

test("Producer refuses an untrusted socket ancestor before creating state", async () => {
  const directory = await mkdtemp("/tmp/producer-review-trust-");
  try {
    const privateParent = join(directory, "private");
    mkdirSync(privateParent, { mode: 0o700 });
    chmodSync(directory, 0o777);
    const socket = join(privateParent, "review.sock");
    const run = () => Promise.reject(new Error("Reviewer must not run"));
    const report = (error: unknown) => {
      throw error;
    };
    await expect(startReviewService(socket, run, report)).rejects.toThrow("untrusted ancestor");
    expect(existsSync(`${socket}.lock`)).toBe(false);
    expect(existsSync(`${socket}.sqlite`)).toBe(false);
    const missing = join(directory, "missing");
    await expect(startReviewService(join(missing, "review.sock"), run, report)).rejects.toThrow("untrusted ancestor");
    expect(existsSync(missing)).toBe(false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("socket review accepts once, retains completed results, and reconciles a running review after restart", async () => {
  const directory = await mkdtemp("/tmp/producer-review-");
  const socketPath = join(directory, "run.sock");
  const url = "https://github.com/acme/example/pull/1";
  let stop: (() => Promise<void>) | undefined;
  const completed = {
    summary: "Inspected exact commits",
    reviewedHeadSha: "a".repeat(40),
    reviewedBaseSha: "b".repeat(40),
    findings: [],
  };
  try {
    const failures: unknown[] = [];
    let started = 0;
    const review = (_url: string, _signal: AbortSignal, snapshotDirectory: string) => {
      expect(snapshotDirectory).toBe(realpathSync(directory));
      started++;
      return Promise.resolve(completed);
    };
    stop = await startReviewService(socketPath, review, (error) => {
      failures.push(error);
    });
    expect(lstatSync(socketPath).mode & 0o777).toBe(0o600);
    const client = createClient(
      ReviewService,
      createConnectTransport({
        httpVersion: "1.1",
        baseUrl: "http://localhost",
        nodeOptions: { socketPath, agent: false },
      }),
    );
    const request = { requestId: "run-1", pullRequestUrl: url };
    await expect(client.lookupReview(request)).rejects.toMatchObject({ code: Code.NotFound });
    expect(started).toBe(0);
    const first = await client.submitReview(request);
    const retry = await client.submitReview(request);
    expect(retry.reviewId).toBe(first.reviewId);
    expect((await client.lookupReview(request)).reviewId).toBe(first.reviewId);
    await expect(
      client.lookupReview({ requestId: "run-1", pullRequestUrl: url.replace(/1$/u, "2") }),
    ).rejects.toMatchObject({ code: Code.AlreadyExists });
    await expect(
      client.submitReview({ requestId: "run-1", pullRequestUrl: url.replace(/1$/u, "2") }),
    ).rejects.toMatchObject({ code: Code.AlreadyExists });
    expect((await client.getReview({ reviewId: first.reviewId })).review?.state).toMatchObject({
      case: "completed",
      value: completed,
    });
    expect(started).toBe(1);
    const snapshot = { targetSha: "b".repeat(40), headSha: "a".repeat(40), diffBaseSha: "c".repeat(40) };
    const interruptedRequest = { requestId: "run-2", pullRequestUrl: url, snapshot };
    const interrupted = await client.submitAssessedReview(interruptedRequest);
    await stop();
    stop = undefined;

    using db = new Database(`${socketPath}.sqlite`);
    db.query("UPDATE reviews SET state = 'running' WHERE id = ?").run(interrupted.reviewId);
    stop = await startReviewService(socketPath, review, (error) => {
      failures.push(error);
    });
    expect((await client.lookupReview(request)).reviewId).toBe(first.reviewId);
    expect((await client.getReview({ reviewId: first.reviewId })).review?.state.case).toBe("completed");
    expect((await client.submitAssessedReview(interruptedRequest)).reviewId).toBe(interrupted.reviewId);
    expect((await client.getReview({ reviewId: interrupted.reviewId })).review).toMatchObject({
      expectedSnapshot: snapshot,
      state: { case: "failed", value: { reason: ReviewFailureReason.REVIEW_INTERRUPTED } },
    });
    expect(started).toBe(2);
    expect(failures).toEqual([]);

    db.query("UPDATE reviews SET payload = ? WHERE id = ?").run(Uint8Array.of(0x0a), first.reviewId);
    expect((await client.lookupReview(request)).reviewId).toBe(first.reviewId);
    await expect(client.submitReview({ ...request, pullRequestUrl: url.replace(/1$/u, "2") })).rejects.toMatchObject({
      code: Code.AlreadyExists,
    });
  } finally {
    await stop?.();
    await rm(directory, { recursive: true, force: true });
  }
});
