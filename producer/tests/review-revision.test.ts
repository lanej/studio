import { create } from "@bufbuild/protobuf";
import { ReviewSnapshotSchema } from "../review-api/review_pb.ts";
import { expect, test } from "bun:test";
import { resolveReviewRevision } from "../reviews/reviewer.ts";

test("Producer resolves the exact draft PR revisions with a single comparison page", async () => {
  const target = { repository: "owner/project", number: "2", url: "https://github.com/owner/project/pull/2" };
  const targetSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  const diffBase = "c".repeat(40);
  const paths: string[] = [];
  const resolved = await resolveReviewRevision(target, (route) => {
    paths.push(route);
    if (route === "repos/owner/project/pulls/2") {
      return Promise.resolve({
        state: "open",
        draft: true,
        base: { sha: targetSha, repo: { private: false } },
        head: { sha: headSha },
      });
    }
    if (route === `repos/owner/project/compare/${targetSha}...${headSha}?per_page=1`) {
      return Promise.resolve({ merge_base_commit: { sha: diffBase } });
    }
    return Promise.reject(new Error(`Unexpected GitHub route ${route}`));
  });
  expect(paths).toHaveLength(2);
  expect(resolved).toEqual({ targetSha, headSha, diffBase });
});

test("Producer keeps a queued review after a description edit and rejects a changed revision", async () => {
  const target = { repository: "owner/project", number: "2", url: "https://github.com/owner/project/pull/2" };
  const targetSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  const diffBase = "c".repeat(40);
  const snapshot = create(ReviewSnapshotSchema, { targetSha, headSha, diffBaseSha: diffBase });
  let body = "Review the receipt compatibility.";
  let head = headSha;
  let base = targetSha;
  let comparisonBase = diffBase;
  const github = (route: string) =>
    Promise.resolve(
      route.includes("/pulls/")
        ? { state: "open", draft: true, body, base: { sha: base, repo: { private: false } }, head: { sha: head } }
        : { merge_base_commit: { sha: comparisonBase } },
    );
  expect(await resolveReviewRevision(target, github, snapshot)).toEqual({ targetSha, headSha, diffBase });
  body = "Edited after review intake.";
  expect(await resolveReviewRevision(target, github, snapshot)).toEqual({ targetSha, headSha, diffBase });
  head = "d".repeat(40);
  await expect(resolveReviewRevision(target, github, snapshot)).rejects.toThrow(
    "draft revision changed after assessment",
  );
  head = headSha;
  base = "e".repeat(40);
  await expect(resolveReviewRevision(target, github, snapshot)).rejects.toThrow(
    "draft revision changed after assessment",
  );
  base = targetSha;
  comparisonBase = "f".repeat(40);
  await expect(resolveReviewRevision(target, github, snapshot)).rejects.toThrow("comparison base differs");
});
