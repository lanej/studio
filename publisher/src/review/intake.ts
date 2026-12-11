import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { parseGitHubPR } from "../github/pr-identity.js";
import { GitHubHTTPError, type GitHubReads } from "../github/reads.js";
import { githubRecord } from "../github/visibility.js";
import { checkReviewDescription } from "../publication/review-description.js";
import { reviewPlan } from "../publication/review-planning.js";
import { draftSnapshot } from "./github-publication.js";

async function enforcementEnabled(github: Pick<GitHubReads, "read">, url: string, target: string): Promise<boolean> {
  const { owner, repository } = parseGitHubPR(url);
  let response: unknown;
  try {
    response = await github.read(`repos/${owner}/${repository}/contents/.publisher/review-intake.json?ref=${target}`);
  } catch (error) {
    if (error instanceof GitHubHTTPError && error.status === 404) return false;
    throw error;
  }
  const file = githubRecord(response);
  const content = file["content"];
  if (file["type"] !== "file" || file["encoding"] !== "base64" || typeof content !== "string" || content.length > 4096)
    throw new Error("Unable to read the target commit’s review intake policy.");
  const policy: unknown = JSON.parse(Buffer.from(content, "base64").toString("utf8"));
  if (githubRecord(policy)["schemaVersion"] !== 1)
    throw new Error("The target commit’s review intake policy must use schemaVersion 1.");
  return true;
}

export async function checkReviewIntake(
  github: Pick<GitHubReads, "read">,
  url: string,
  cwd: string,
  assessment: string | undefined,
) {
  const snapshot = await draftSnapshot(github, url);
  let diffBaseSha: string | undefined;
  if (await enforcementEnabled(github, url, snapshot.target)) {
    if (assessment === undefined)
      throw new Error(
        "This repository requires --assessment FILE. Generate the assessment with publisher pr plan against the draft’s base and head.",
      );

    const plan = await reviewPlan(cwd, snapshot.target, snapshot.head, resolve(cwd, assessment));
    if (plan.kind !== "review_plan") throw new Error("The draft has no assessable change.");
    const check = checkReviewDescription(plan, snapshot.body);
    if (!check.valid) {
      const remaining = check.omittedWritingFindings;
      const more =
        remaining > 0
          ? ` ${String(remaining)} more writing findings. Run publisher pr plan with --body-file after revising.`
          : "";
      throw new Error(`The ${plan.level} review description needs changes.\n${check.errors.join("\n")}${more}`);
    }
    diffBaseSha = plan.revision.diffBase;
  }

  const current = await draftSnapshot(github, url);
  if (current.head !== snapshot.head || current.target !== snapshot.target || current.body !== snapshot.body)
    throw new Error(
      "The draft changed during assessment. Review the current revision and description before retrying.",
    );
  if (diffBaseSha === undefined) return;
  return {
    targetSha: snapshot.target,
    headSha: snapshot.head,
    diffBaseSha,
    bodySha256: createHash("sha256").update(snapshot.body).digest("hex"),
  };
}
