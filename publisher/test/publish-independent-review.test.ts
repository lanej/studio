import { test, expect } from "bun:test";
import assert from "node:assert/strict";
import { create } from "@bufbuild/protobuf";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseCommand } from "../src/cli/arguments.js";
import {
  DiffSide,
  FindingSeverity,
  ReviewCompletedSchema,
} from "../src/gen/producer/v1/review_pb.js";
import { GitHubHTTPError, GitHubRateLimitError, type GitHubReads } from "../src/github/reads.js";
import { publishReview, recoverPublication } from "../src/review/github-publication.js";
import { ReviewPublicationStore } from "../src/review/publication-store.js";

const url = "https://github.com/example/project/pull/11";
const head = "2".repeat(40);
const reviewedBase = "1".repeat(40);
const target = "3".repeat(40);
const review = create(ReviewCompletedSchema, {
  reviewedHeadSha: head,
  reviewedBaseSha: reviewedBase,
  summary: "One actionable regression.",
  findings: [
    {
      findingId: "one",
      severity: FindingSeverity.HIGH,
      title: "Missing fallback",
      detail: "This removes fallback behavior for a valid lookup.",
      location: { path: "lib.ts", side: DiffSide.HEAD, startLine: 7 },
    },
    {
      findingId: "two",
      severity: FindingSeverity.MEDIUM,
      title: "Incorrect location",
      detail: "This candidate is outside the published diff. <img src=x>",
      location: { path: "other.ts", side: DiffSide.HEAD, startLine: 100 },
    },
  ],
});

function fixture(dropReply: boolean, privateReady = false) {
  let posted: Record<string, unknown> | undefined;
  let attemptCount = 0;
  let currentHead = head;
  let currentBase = reviewedBase;
  let state = "open";
  const github: Pick<GitHubReads, "read" | "post"> = {
    read(path) {
      if (path === "user") {
        return Promise.resolve({ id: 1234 });
      }

      if (path.endsWith("/pulls/11")) {
        return Promise.resolve({
          state,
          draft: !privateReady,
          head: { sha: currentHead },
          base: { sha: target, repo: { private: privateReady } },
        });
      }

      if (path.includes("/compare/")) {
        return Promise.resolve({
          merge_base_commit: { sha: currentBase },
          files: [{ filename: "lib.ts", patch: "@@ -7,1 +7,1 @@\n-old\n+new" }],
        });
      }

      if (path.includes("/reviews?")) {
        return Promise.resolve(posted ? [posted] : []);
      }

      throw new Error(`Unexpected GitHub path ${path}`);
    },
    post(path, fields, _signal, beforeSend) {
      expect(path).toBe("repos/example/project/pulls/11/reviews");
      expect(fields["event"]).toBe("COMMENT");
      expect(fields["commit_id"]).toBe(head);
      expect(fields["body"]).toContain("Incorrect location");
      expect(fields["body"]).not.toContain("<img");
      expect(fields["comments"]).toEqual(
        currentBase === reviewedBase
          ? [
              {
                path: "lib.ts",
                line: 7,
                side: "RIGHT",
                body: "**HIGH · Missing fallback**\n\nThis removes fallback behavior for a valid lookup.",
              },
            ]
          : [],
      );
      beforeSend?.();
      attemptCount++;
      posted = {
        id: 912,
        state: "COMMENTED",
        commit_id: head,
        user: { id: 1234 },
        body: fields["body"],
      };

      return dropReply
        ? Promise.reject(new Error("connection lost after POST"))
        : Promise.resolve(posted);
    },
  };

  return {
    github,
    posts: () => attemptCount,
    advance: () => {
      currentHead = "9".repeat(40);
    },
    close: () => {
      state = "closed";
    },
    rebase: () => {
      currentBase = "8".repeat(40);
    },
  };
}

test("review commands parse through Publisher's CLI", () => {
  const parsed = parseCommand([
    "review",
    "request",
    url,
    "--producer-socket",
    "/tmp/producer.sock",
    "--request-id",
    "one",
  ]);
  expect(parsed.positionals).toEqual(["review-request", url]);
  expect(parsed.capability).toBe("review");
  expect(parsed.values["producer-socket"]).toBe("/tmp/producer.sock");
  expect(() =>
    parseCommand(["review", "request", url, "--producer-socket", "/tmp/producer.sock"]),
  ).toThrow("request-id");
});

test("a lost GitHub response on a private ready PR is reconciled after reopening durable state", async () => {
  const root = mkdtempSync(join(tmpdir(), "publisher-review-"));
  const fake = fixture(true, true);
  let store = new ReviewPublicationStore(root);
  try {
    await assert.rejects(
      publishReview(store, "review-one", url, review, fake.github),
      /unconfirmed/u,
    );
    store.close();
    store = new ReviewPublicationStore(root);
    const result = await recoverPublication(store, "review-one", fake.github);
    expect(result?.reviewUrl).toBe(`${url}#pullrequestreview-912`);
    expect(store.find("review-one")?.reviewUrl).toBe(`${url}#pullrequestreview-912`);
    expect(fake.posts()).toBe(1);
  } finally {
    store.close();
    rmSync(root, { force: true, recursive: true });
  }
});

test("a changed head prevents publication and a changed diff base falls back to summary", async () => {
  const root = mkdtempSync(join(tmpdir(), "publisher-review-"));
  const store = new ReviewPublicationStore(root);
  try {
    const closed = fixture(false, true);
    closed.close();
    await assert.rejects(
      publishReview(store, "closed", url, review, closed.github),
      /requires an open PR/u,
    );
    expect(closed.posts()).toBe(0);

    const stale = fixture(false, true);
    stale.advance();
    await assert.rejects(
      publishReview(store, "review-one", url, review, stale.github),
      /head advanced/u,
    );
    expect(stale.posts()).toBe(0);
    expect(store.find("review-one")).toBeUndefined();

    const changedBase = fixture(false);
    changedBase.rebase();
    const link = await publishReview(store, "review-two", url, review, changedBase.github);
    expect(link).toBe(`${url}#pullrequestreview-912`);
    expect(changedBase.posts()).toBe(1);

    const unavailable = fixture(false);
    unavailable.rebase();
    const unavailableComparison: Pick<GitHubReads, "read" | "post"> = {
      read(path) {
        if (path.includes("/compare/")) {
          return Promise.reject(new GitHubHTTPError(404));
        }

        return unavailable.github.read(path);
      },
      post: unavailable.github.post,
    };
    expect(await publishReview(store, "review-three", url, review, unavailableComparison)).toBe(
      link,
    );
    expect(unavailable.posts()).toBe(1);
  } finally {
    store.close();
    rmSync(root, { force: true, recursive: true });
  }
});

test("a definite GitHub rate limit permits the same review ID after its saved deadline", async () => {
  const root = mkdtempSync(join(tmpdir(), "publisher-review-"));
  let now = 1000;
  const retryAt = 3000;
  const store = new ReviewPublicationStore(root, () => now);
  const fake = fixture(false);
  const github: Pick<GitHubReads, "read" | "post"> = {
    read: fake.github.read,
    post(_path, _fields, _signal, beforeSend) {
      beforeSend?.();
      return Promise.reject(new GitHubRateLimitError(retryAt));
    },
  };
  try {
    await assert.rejects(
      publishReview(store, "review-one", url, review, github),
      /GitHub rate limit/u,
    );
    expect(store.find("review-one")?.retryAtMs).toBe(retryAt);
    await assert.rejects(
      publishReview(store, "review-one", url, review, fake.github),
      /retry after/u,
    );
    expect(fake.posts()).toBe(0);
    now = retryAt;
    const link = await publishReview(store, "review-one", url, review, fake.github);
    expect(link).toBe(`${url}#pullrequestreview-912`);
    expect(fake.posts()).toBe(1);
    expect(store.find("review-one")?.retryAtMs).toBeUndefined();
  } finally {
    store.close();
    rmSync(root, { force: true, recursive: true });
  }
});
