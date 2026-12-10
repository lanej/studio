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
