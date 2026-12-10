import { createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { ParsedCommand } from "../cli/contracts.js";
import { printResult } from "../cli/output.js";
import { schedulerClient } from "../client.js";
import { ReviewFailureReason, ReviewService } from "../gen/producer/v1/review_pb.js";
import { canonicalPR } from "../github/pr-identity.js";
import { githubReads } from "../github/reads.js";
import { draftSnapshot, publishReview, recoverPublication } from "./github-publication.js";
import { ReviewPublicationStore } from "./publication-store.js";

export function producerClient(path: string) {
  const socketPath = resolve(path);
  const socket = lstatSync(socketPath);
  const parent = lstatSync(dirname(socketPath));
  const owner = process.geteuid?.();
  if (
    !socket.isSocket() ||
    (socket.mode & 0o077) !== 0 ||
    socket.uid !== owner ||
    !parent.isDirectory() ||
    parent.uid !== owner ||
    (parent.mode & 0o077) !== 0
  ) {
    throw new Error("Expected a private Producer Unix socket and directory owned by the current user");
  }
  return createClient(
    ReviewService,
    createConnectTransport({
      httpVersion: "1.1",
      baseUrl: "http://localhost",
      nodeOptions: { socketPath, agent: false },
      defaultTimeoutMs: 10000,
    }),
  );
}

async function trackedDraft(directory: string, url: string): Promise<void> {
  const { pr } = await schedulerClient(directory).getTrackedPullRequest({ id: url });
  if (pr?.enabled !== true || canonicalPR(pr.url) !== url) throw new Error("Publisher must be tracking the draft PR");
}

export async function reviewCLI(parsed: ParsedCommand): Promise<void> {
  const [command, input] = parsed.positionals;
  const socketPath = parsed.values["producer-socket"];
  const directory = parsed.values.state;
  if (input === undefined || directory === undefined || typeof socketPath !== "string")
    throw new Error("A Producer socket, Publisher state directory and review target are required");
  if (command === "review-request") {
    const pullRequestUrl = canonicalPR(input);
    const requestId = parsed.values["request-id"];
    if (requestId === undefined) throw new Error("A stable review request ID is required");
    await trackedDraft(directory, pullRequestUrl);
    await draftSnapshot(githubReads, pullRequestUrl);
    const { reviewId } = await producerClient(socketPath).submitReview({ pullRequestUrl, requestId });
    if (reviewId === "") throw new Error("Producer did not return a review ID");
    printResult(parsed, { reviewId, pullRequestUrl });
    return;
  }

  if (command === "review-publish") {
    const store = new ReviewPublicationStore(directory);
    try {
      const receipt = await recoverPublication(store, input, githubReads);
      if (receipt !== undefined) {
        printResult(parsed, { reviewId: input, ...receipt });
        return;
      }
      const review = await loadReview(socketPath, input);
      if (review.state.case !== "completed") throw new Error("Producer review has not completed");
      const pullRequestUrl = canonicalPR(review.pullRequestUrl);
      await trackedDraft(directory, pullRequestUrl);
      const completed = review.state.value;
      const reviewUrl = await publishReview(store, input, pullRequestUrl, completed);
      printResult(parsed, { reviewId: input, pullRequestUrl, reviewedHeadSha: completed.reviewedHeadSha, reviewUrl });
    } finally {
      store.close();
    }
    return;
  }
  if (command !== "review-status") throw new Error("Unknown review command");
  const review = await loadReview(socketPath, input);
  const state = review.state.case;
  const details =
    review.state.case === "completed"
      ? { reviewedHeadSha: review.state.value.reviewedHeadSha, findings: review.state.value.findings.length }
      : review.state.case === "failed"
        ? {
            reason: Object.hasOwn(ReviewFailureReason, review.state.value.reason)
              ? ReviewFailureReason[review.state.value.reason]
              : "UNKNOWN",
          }
        : {};
  printResult(parsed, { reviewId: input, pullRequestUrl: canonicalPR(review.pullRequestUrl), state, ...details });
}

async function loadReview(socketPath: string, input: string) {
  const { review } = await producerClient(socketPath).getReview({ reviewId: input });
  if (review?.reviewId !== input || review.state.case === undefined)
    throw new Error("Producer did not return the requested review");
  return review;
}
