import { Database } from "bun:sqlite";
import { dlopen, FFIType } from "bun:ffi";
import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  unlinkSync,
  type Stats,
} from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import {
  ReviewFailureReason,
  ReviewSchema,
  ReviewService,
  type ReviewCompletedSchema,
  type ReviewSnapshot,
} from "../review-api/review_pb.ts";
import { githubPullRequest } from "./target.ts";

type ReviewResult = MessageInitShape<typeof ReviewCompletedSchema>;
type ReviewState = NonNullable<MessageInitShape<typeof ReviewSchema>["state"]>;
type Reviewer = (
  url: string,
  signal: AbortSignal,
  directory: string,
  snapshot?: ReviewSnapshot,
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

function lock(socket: string): () => void {
  const lib = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  try {
    const descriptor = openSync(`${socket}.lock`, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    if (lib.symbols.flock(descriptor, 2 | 4) !== 0) {
      closeSync(descriptor);
      throw new Error("A Producer review service already owns this socket.");
    }
    return () => {
      closeSync(descriptor);
    };
  } finally {
    lib.close();
  }
}

async function clearStaleSocket(path: string, owner: number) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return;
  if (!stat.isSocket() || stat.uid !== owner)
    throw new Error("Refusing to replace an unexpected file at the Producer review socket.");
  await new Promise<void>((resolve, reject) => {
    const connection = createConnection(path);
    connection.on("error", (error) => {
      if ("code" in error && error.code === "ECONNREFUSED") resolve();
      else reject(error);
    });
    connection.setTimeout(1000, () => {
      connection.destroy(new Error("Unable to confirm the Producer review socket is stale."));
    });
    connection.once("connect", () => {
      connection.destroy(new Error("A service is already listening on the Producer review socket."));
    });
  });
  unlinkSync(path);
}

function trustedDirectory(directory: string, owner: number): Stats {
  const parent = dirname(directory);
  if (parent !== directory) trustedDirectory(parent, owner);
  const stat = lstatSync(directory);
  if (
    !stat.isDirectory() ||
    (stat.uid !== 0 && stat.uid !== owner) ||
    ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0)
  )
    throw new Error("Producer Unix socket directory has an untrusted ancestor");
  return stat;
}

function prepareDirectory(path: string, owner: number): string {
  let directory: string;
  try {
    directory = realpathSync(path);
  } catch (error) {
    const parent = dirname(path);
    if (parent === path || !(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    directory = join(prepareDirectory(parent, owner), basename(path));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  trustedDirectory(directory, owner);
  return directory;
}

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

  const unlock = lock(socket);
  const databasePath = `${socket}.sqlite`;
  let database: Database | undefined;
  let hasSocket = false;
  const controller = new AbortController();
  let active: Promise<void> | undefined;
  try {
    await clearStaleSocket(socket, parent.uid);
    const existingDatabase = lstatSync(databasePath, { throwIfNoEntry: false });
    if (
      existingDatabase !== undefined &&
      (!existingDatabase.isFile() || existingDatabase.uid !== parent.uid || (existingDatabase.mode & 0o077) !== 0)
    )
      throw new Error("The Producer review database must be a private regular file.");
    closeSync(openSync(databasePath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600));
    database = new Database(databasePath, { strict: true });
    const db = database;
    db.exec(`CREATE TABLE IF NOT EXISTS reviews (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, url TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'done')), payload BLOB NOT NULL
    ) STRICT;`);
    const findRequest = db.query<{ id: string; url: string; payload: Uint8Array }, [string]>(
      "SELECT id, url, payload FROM reviews WHERE request_id = ?",
    );
    const requestIdentity = (requestId: string, pullRequestUrl: string) => {
      if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(requestId))
        throw new ConnectError("A review request ID is required", Code.InvalidArgument);
      const target = githubPullRequest(pullRequestUrl);
      if (!target) throw new ConnectError("Expected a github.com pull request URL", Code.InvalidArgument);
      const previous = findRequest.get(requestId) ?? undefined;
      if (previous && previous.url !== target.url)
        throw new ConnectError("Review request ID was already used", Code.AlreadyExists);
      return { url: target.url, previous };
    };
    const findPayload = db.query<{ payload: Uint8Array }, [string]>("SELECT payload FROM reviews WHERE id = ?");
    const next = db.query<{ id: string; url: string; payload: Uint8Array }, []>(
      "SELECT id, url, payload FROM reviews WHERE state = 'queued' ORDER BY rowid LIMIT 1",
    );
    const update = db.query("UPDATE reviews SET state = ?, payload = ? WHERE id = ? AND state = ?");
    const insert = db.query("INSERT INTO reviews (id, request_id, url, state, payload) VALUES (?, ?, ?, 'queued', ?)");
    const encode = (id: string, url: string, state: ReviewState, expectedSnapshot?: ReviewSnapshot) =>
      toBinary(ReviewSchema, create(ReviewSchema, { reviewId: id, pullRequestUrl: url, state, expectedSnapshot }));
    const running = db.query<{ id: string; url: string; payload: Uint8Array }, []>(
      "SELECT id, url, payload FROM reviews WHERE state = 'running'",
    );
    db.transaction(() => {
      for (const { id, url, payload } of running.all())
        update.run(
          "done",
          encode(id, url, { case: "failed", value: interrupted }, fromBinary(ReviewSchema, payload).expectedSnapshot),
          id,
          "running",
        );
    })();

    async function drain() {
      while (!controller.signal.aborted) {
        const request = next.get();
        if (!request) return;
        const { id, url, payload } = request;
        const snapshot = fromBinary(ReviewSchema, payload).expectedSnapshot;
        update.run("running", encode(id, url, { case: "running", value: {} }, snapshot), id, "queued");
        let result: ReviewState;
        try {
          const value = await runReview(url, controller.signal, directory, snapshot);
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
        update.run("done", encode(id, url, result, snapshot), id, "running");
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
          if (!controller.signal.aborted && next.get() !== null) wake();
        });
    };
    function submit(requestId: string, pullRequestUrl: string, snapshot?: ReviewSnapshot) {
      const { url, previous } = requestIdentity(requestId, pullRequestUrl);
      if (previous !== undefined) {
        const expected = fromBinary(ReviewSchema, previous.payload).expectedSnapshot;
        if (
          expected?.targetSha !== snapshot?.targetSha ||
          expected?.headSha !== snapshot?.headSha ||
          expected?.diffBaseSha !== snapshot?.diffBaseSha ||
          expected?.bodySha256 !== snapshot?.bodySha256
        )
          throw new ConnectError("Review request ID was already used for a different snapshot", Code.AlreadyExists);
        return { reviewId: previous.id };
      }
      if (controller.signal.aborted) throw new ConnectError("Review processing paused", Code.Unavailable);
      const id = randomUUID();
      insert.run(id, requestId, url, encode(id, url, { case: "queued", value: {} }, snapshot));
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
                ) ||
                !/^[0-9a-f]{64}$/u.test(snapshot.bodySha256)
              )
                throw new ConnectError(
                  "An exact assessed draft revision and body digest are required",
                  Code.InvalidArgument,
                );
              return submit(request.requestId, request.pullRequestUrl, snapshot);
            },
            lookupReview(request) {
              const { previous } = requestIdentity(request.requestId, request.pullRequestUrl);
              if (previous === undefined) throw new ConnectError("Review request not found", Code.NotFound);
              return { reviewId: previous.id };
            },
            getReview(request) {
              const row = findPayload.get(request.reviewId);
              if (!row) throw new ConnectError("Review not found", Code.NotFound);
              return { review: fromBinary(ReviewSchema, row.payload) };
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
        db.close();
        if (lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) unlinkSync(socket);
        unlock();
      }
    };
  } catch (error) {
    database?.close();
    if (hasSocket && lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) unlinkSync(socket);
    unlock();
    throw error;
  }
}
