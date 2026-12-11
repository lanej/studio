import { createHash } from "node:crypto";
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

test("Producer rejects a queued assessment after the saved draft is edited or pushed", async () => {
  const target = { repository: "owner/project", number: "2", url: "https://github.com/owner/project/pull/2" };
  const targetSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  const diffBase = "c".repeat(40);
  const approvedBody = "Review the receipt compatibility.";
  const snapshot = create(ReviewSnapshotSchema, {
    targetSha,
    headSha,
    diffBaseSha: diffBase,
    bodySha256: createHash("sha256").update(approvedBody).digest("hex"),
  });
  let body = approvedBody;
  let head = headSha;
  const github = (route: string) =>
    Promise.resolve(
      route.includes("/pulls/")
        ? { state: "open", draft: true, body, base: { sha: targetSha, repo: { private: false } }, head: { sha: head } }
        : { merge_base_commit: { sha: diffBase } },
    );
  expect(await resolveReviewRevision(target, github, snapshot)).toEqual({ targetSha, headSha, diffBase });
  body = "Edited after review intake.";
  await expect(resolveReviewRevision(target, github, snapshot)).rejects.toThrow("draft changed after assessment");
  body = approvedBody;
  head = "d".repeat(40);
  await expect(resolveReviewRevision(target, github, snapshot)).rejects.toThrow("draft changed after assessment");
});
