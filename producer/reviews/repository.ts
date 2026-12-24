import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import type { Receipt } from "../runtime/guidance/session.ts";
import { Database } from "bun:sqlite";
import { closeSync, constants, lstatSync, openSync } from "node:fs";
import { ReviewSchema, type ReviewFailedSchema, type ReviewSnapshot } from "../review-api/review_pb.ts";

export interface DraftGuidanceReceipt {
  session: string;
  role: "reviewer";
  targetSha: string;
  diffBase: string;
  headSha: string;
  entries: Receipt[];
}

type ReviewState = NonNullable<MessageInitShape<typeof ReviewSchema>["state"]>;
type ReviewIdentity = { id: string; url: string };
type ReviewRequest = ReviewIdentity & { snapshot: ReviewSnapshot | undefined };
type ReviewRow = ReviewIdentity & { payload: Uint8Array };
export type ReviewOutcome = Extract<ReviewState, { case: "completed" | "failed" }>;

function decodeRequest(row: ReviewRow): ReviewRequest {
  const snapshot = fromBinary(ReviewSchema, row.payload).expectedSnapshot;
  return { id: row.id, url: row.url, snapshot };
}

function encode({ id, url, snapshot }: ReviewRequest, state: ReviewState) {
  return toBinary(
    ReviewSchema,
    create(ReviewSchema, { reviewId: id, pullRequestUrl: url, state, expectedSnapshot: snapshot }),
  );
}

export function openReviewRepository(path: string, owner: number) {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing !== undefined && (!existing.isFile() || existing.uid !== owner || (existing.mode & 0o077) !== 0))
    throw new Error("The Producer review database must be a private regular file.");
  closeSync(openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600));
  const db = new Database(path, { strict: true });
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS reviews (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, url TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'done')), payload BLOB NOT NULL
    ) STRICT;`);
    db.exec(`CREATE TABLE IF NOT EXISTS review_guidance (
      review_id TEXT NOT NULL REFERENCES reviews(id), record TEXT NOT NULL
    ) STRICT;`);
    const findRequest = db.query<ReviewIdentity, [string]>("SELECT id, url FROM reviews WHERE request_id = ?");
    const findReview = db.query<{ payload: Uint8Array }, [string]>("SELECT payload FROM reviews WHERE id = ?");
    const next = db.query<ReviewRow, []>(
      "SELECT id, url, payload FROM reviews WHERE state = 'queued' ORDER BY rowid LIMIT 1",
    );
    const running = db.query<ReviewRow, []>("SELECT id, url, payload FROM reviews WHERE state = 'running'");
    const update = db.query("UPDATE reviews SET state = ?, payload = ? WHERE id = ? AND state = ?");
    const insert = db.query("INSERT INTO reviews (id, request_id, url, state, payload) VALUES (?, ?, ?, 'queued', ?)");

    function finish(request: ReviewRequest, result: ReviewOutcome) {
      update.run("done", encode(request, result), request.id, "running");
    }

    const recoverInterrupted = db.transaction((failure: MessageInitShape<typeof ReviewFailedSchema>) => {
      for (const row of running.all()) finish(decodeRequest(row), { case: "failed", value: failure });
    });

    return {
      recordGuidance(id: string, receipt: DraftGuidanceReceipt) {
        db.query("INSERT INTO review_guidance VALUES (?, ?)").run(id, JSON.stringify(receipt));
      },
      findByRequestId(requestId: string) {
        return findRequest.get(requestId) ?? undefined;
      },
      get(reviewId: string) {
        const row = findReview.get(reviewId);
        return row === null ? undefined : fromBinary(ReviewSchema, row.payload);
      },
      enqueue(requestId: string, request: ReviewRequest) {
        insert.run(request.id, requestId, request.url, encode(request, { case: "queued", value: {} }));
      },
      nextQueued() {
        const row = next.get();
        return row === null ? undefined : decodeRequest(row);
      },
      hasQueued() {
        return next.get() !== null;
      },
      start(request: ReviewRequest) {
        update.run("running", encode(request, { case: "running", value: {} }), request.id, "queued");
      },
      finish,
      recoverInterrupted,
      close() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
