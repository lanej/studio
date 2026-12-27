import type { MessageInitShape } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import { basename, dirname, join, resolve } from "node:path";
import {
  ReviewFailureReason,
  ReviewService,
  type ReviewCompletedSchema,
  type ReviewSnapshot,
} from "../review-api/review_pb.ts";
import { openReviewRepository, type DraftGuidanceReceipt, type ReviewOutcome } from "./repository.ts";
import { githubPullRequest } from "./target.ts";
import { clearStaleSocket, lockSocket, prepareDirectory } from "../private-socket.ts";

type ReviewResult = MessageInitShape<typeof ReviewCompletedSchema>;
type Reviewer = (
  url: string,
  signal: AbortSignal,
  directory: string,
  snapshot: ReviewSnapshot | undefined,
  record: (receipt: DraftGuidanceReceipt) => void,
) => Promise<ReviewResult>;

export class ReviewFailure extends Error {
  constructor(
    readonly reason: ReviewFailureReason,
    message: string,
  ) {
    super(message);
  }
}

const interrupted = {
  reason: ReviewFailureReason.REVIEW_INTERRUPTED,
  summary: "Producer stopped during the review. Submit a new review request to retry.",
};

export async function startReviewService(
  socketPath: string,
  runReview: Reviewer,
  reportError: (error: unknown) => void,
) {
  const owner = process.geteuid?.();
  if (owner === undefined) throw new Error("Producer review requires a Unix user identity.");
  const requested = resolve(socketPath);
  const directory = prepareDirectory(dirname(requested), owner);
  const socket = join(directory, basename(requested));
  const parent = lstatSync(directory);
  if ((parent.mode & 0o077) !== 0 || parent.uid !== owner)
    throw new Error("The Producer review socket requires a private directory owned by the current user.");

  const unlock = lockSocket(socket);
  let repository: ReturnType<typeof openReviewRepository> | undefined;
  let hasSocket = false;
  const controller = new AbortController();
  let active: Promise<void> | undefined;
  try {
    await clearStaleSocket(socket, parent.uid);
    const reviews = openReviewRepository(`${socket}.sqlite`, parent.uid);
    repository = reviews;
    reviews.recoverInterrupted(interrupted);
    const requestIdentity = (requestId: string, pullRequestUrl: string) => {
      if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(requestId))
        throw new ConnectError("A review request ID is required", Code.InvalidArgument);
      const target = githubPullRequest(pullRequestUrl);
      if (!target) throw new ConnectError("Expected a github.com pull request URL", Code.InvalidArgument);
      const previous = reviews.findByRequestId(requestId);
      if (previous && previous.url !== target.url)
        throw new ConnectError("Review request ID was already used", Code.AlreadyExists);
      return { url: target.url, previous };
    };

    async function drain() {
      while (!controller.signal.aborted) {
        const request = reviews.nextQueued();
        if (!request) return;
        reviews.start(request);
        let result: ReviewOutcome;
        try {
          const value = await runReview(request.url, controller.signal, directory, request.snapshot, (receipt) =>
            reviews.recordGuidance(request.id, receipt),
          );
          controller.signal.throwIfAborted();
          result = { case: "completed", value };
        } catch (error) {
          result = {
            case: "failed",
            value: controller.signal.aborted
              ? interrupted
              : error instanceof ReviewFailure
                ? { reason: error.reason, summary: error.message }
                : { reason: ReviewFailureReason.WORKER_FAILED, summary: "The Producer reviewer did not complete." },
          };
        }
        reviews.finish(request, result);
      }
    }

    const wake = () => {
      if (active !== undefined || controller.signal.aborted) return;
      active = drain()
        .catch((error: unknown) => {
          controller.abort();
          reportError(error);
        })
        .finally(() => {
          active = undefined;
          if (!controller.signal.aborted && reviews.hasQueued()) wake();
        });
    };
    function submit(requestId: string, pullRequestUrl: string, snapshot?: ReviewSnapshot) {
      const { url, previous } = requestIdentity(requestId, pullRequestUrl);
      if (previous !== undefined) {
        const expected = reviews.get(previous.id)?.expectedSnapshot;
        if (
          expected?.targetSha !== snapshot?.targetSha ||
          expected?.headSha !== snapshot?.headSha ||
          expected?.diffBaseSha !== snapshot?.diffBaseSha
        )
          throw new ConnectError("Review request ID was already used for a different snapshot", Code.AlreadyExists);
        return { reviewId: previous.id };
      }
      if (controller.signal.aborted) throw new ConnectError("Review processing paused", Code.Unavailable);
      const id = randomUUID();
      reviews.enqueue(requestId, { id, url, snapshot });
      wake();
      return { reviewId: id };
    }
    const server = createServer(
      connectNodeAdapter({
        grpc: false,
        grpcWeb: false,
        readMaxBytes: 4096,
        writeMaxBytes: 128 * 1024,
        routes(router) {
          router.service(ReviewService, {
            submitReview(request) {
              return submit(request.requestId, request.pullRequestUrl);
            },
            submitAssessedReview(request) {
              const snapshot = request.snapshot;
              if (
                !snapshot ||
                ![snapshot.targetSha, snapshot.headSha, snapshot.diffBaseSha].every((sha) =>
                  /^[0-9a-f]{40}$/u.test(sha),
                )
              )
                throw new ConnectError("An exact assessed draft revision is required", Code.InvalidArgument);
              return submit(request.requestId, request.pullRequestUrl, snapshot);
            },
            lookupReview(request) {
              const { previous } = requestIdentity(request.requestId, request.pullRequestUrl);
              if (previous === undefined) throw new ConnectError("Review request not found", Code.NotFound);
              return { reviewId: previous.id };
            },
            getReview(request) {
              const review = reviews.get(request.reviewId);
              if (!review) throw new ConnectError("Review not found", Code.NotFound);
              return { review };
            },
          });
        },
      }),
    );
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, () => {
        hasSocket = true;
        server.off("error", reject);
        try {
          chmodSync(socket, 0o600);
          resolve();
        } catch (error) {
          server.close(() => {
            reject(error instanceof Error ? error : new Error(String(error)));
          });
        }
      });
    });
    wake();

    return async () => {
      controller.abort();
      try {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) reject(error);
            else resolve();
          });
          server.closeAllConnections();
        });
        await active;
      } finally {
        reviews.close();
        if (lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) unlinkSync(socket);
        unlock();
      }
    };
  } catch (error) {
    repository?.close();
    if (hasSocket && lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) unlinkSync(socket);
    unlock();
    throw error;
  }
}
