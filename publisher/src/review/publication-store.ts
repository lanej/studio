import { chmodSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { privateDirectory } from "../publication/store.js";

interface PublicationAttempt {
  marker: string;
  actorId: string;
  pullRequestUrl: string;
  reviewedHeadSha: string;
  reviewUrl?: string;
  rejectedStatus?: number;
  retryAtMs?: number;
}

export class ReviewPublicationStore implements Disposable {
  private readonly db: DatabaseSync;

  constructor(
    stateDirectory: string,
    private readonly now: () => number = Date.now,
  ) {
    const directory = join(stateDirectory, "review-publications");
    privateDirectory(directory);
    const file = join(directory, "reviews.sqlite");
    try {
      if (!lstatSync(file).isFile()) {
        throw new Error("Review publication storage must be a regular file");
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw new Error("Review publication storage is unavailable", { cause: error });
      }
    }
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS review_publications (
        review_id TEXT PRIMARY KEY,
        pull_url TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        marker TEXT NOT NULL UNIQUE,
        actor_id TEXT NOT NULL,
        review_url TEXT,
        rejected_status INTEGER,
        retry_at_ms INTEGER
      ) STRICT
    `);
  }

  close(): void {
    this.db.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  find(reviewId: string): PublicationAttempt | undefined {
    const row = this.db
      .prepare(
        "SELECT pull_url, head_sha, marker, actor_id, review_url, rejected_status, retry_at_ms FROM review_publications WHERE review_id=?",
      )
      .get(reviewId);
    if (row === undefined) {
      return undefined;
    }

    const { pull_url, head_sha, marker, actor_id, review_url, rejected_status, retry_at_ms } = row;
    if (
      typeof pull_url !== "string" ||
      typeof head_sha !== "string" ||
      typeof marker !== "string" ||
      typeof actor_id !== "string" ||
      (review_url !== null && typeof review_url !== "string") ||
      (rejected_status !== null && typeof rejected_status !== "number") ||
      (retry_at_ms !== null && typeof retry_at_ms !== "number")
    ) {
      throw new Error("Invalid saved review publication receipt");
    }

    return {
      pullRequestUrl: pull_url,
      reviewedHeadSha: head_sha,
      marker,
      actorId: actor_id,
      ...(review_url === null ? {} : { reviewUrl: review_url }),
      ...(rejected_status === null ? {} : { rejectedStatus: rejected_status }),
      ...(retry_at_ms === null ? {} : { retryAtMs: retry_at_ms }),
    };
  }

  begin(
    reviewId: string,
    pullRequestUrl: string,
    reviewedHeadSha: string,
    actorId: string,
    marker: string,
  ): void {
    const saved = this.db
      .prepare(
        `INSERT INTO review_publications(review_id, pull_url, head_sha, marker, actor_id) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(review_id) DO UPDATE SET marker=excluded.marker, actor_id=excluded.actor_id, retry_at_ms=NULL
        WHERE pull_url=excluded.pull_url AND head_sha=excluded.head_sha AND review_url IS NULL
          AND rejected_status IS NULL AND retry_at_ms<=?`,
      )
      .run(reviewId, pullRequestUrl, reviewedHeadSha, marker, actorId, this.now());
    if (saved.changes === 0) {
      throw new Error("Review publication already attempted; retry to inspect its receipt");
    }
  }

  confirm(reviewId: string, url: string): void {
    this.db
      .prepare(
        "UPDATE review_publications SET review_url=? WHERE review_id=? AND rejected_status IS NULL",
      )
      .run(url, reviewId);
  }

  requireRetryDeadline(retryAtMs: number): void {
    if (this.now() < retryAtMs) {
      throw new Error(
        `GitHub rate limited this publication; retry after ${new Date(retryAtMs).toISOString()}`,
      );
    }
  }

  rateLimited(reviewId: string, retryAtMs: number): void {
    this.db
      .prepare(
        "UPDATE review_publications SET retry_at_ms=? WHERE review_id=? AND review_url IS NULL",
      )
      .run(retryAtMs, reviewId);
  }

  reject(reviewId: string, status: number): void {
    this.db
      .prepare(
        "UPDATE review_publications SET rejected_status=? WHERE review_id=? AND review_url IS NULL",
      )
      .run(status, reviewId);
  }
}
