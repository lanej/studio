import { resolve } from "node:path";
import { parseGitHubPR } from "../github/pr-identity.js";
import { GitHubHTTPError, type GitHubReads } from "../github/reads.js";
import { githubRecord } from "../github/visibility.js";
import { checkReviewDescription } from "../publication/review-description.js";
import { reviewPlan } from "../publication/review-planning.js";
import {
  parseReviewIntakeContract,
  reviewIntakeMaxBytes,
  reviewIntakePath,
} from "../publication/review-policy.js";
import { openPullSnapshot } from "./github-publication.js";

async function readReviewIntake(github: Pick<GitHubReads, "read">, url: string, target: string) {
  const { owner, repository } = parseGitHubPR(url);
  let response: unknown;
  try {
    response = await github.read(
      `repos/${owner}/${repository}/contents/${reviewIntakePath}?ref=${target}`,
    );
  } catch (error) {
    if (error instanceof GitHubHTTPError && error.status === 404) {
      return;
    }

    throw error;
  }
  const file = githubRecord(response);
  const content = file["content"];
  if (
    file["type"] !== "file" ||
    file["encoding"] !== "base64" ||
    typeof content !== "string" ||
    content.length > reviewIntakeMaxBytes * 2
  ) {
    throw new Error("Unable to read the target commit’s review intake policy.");
  }

  const decoded = Buffer.from(content, "base64");
  if (decoded.byteLength > reviewIntakeMaxBytes) {
    throw new Error("The target commit’s review intake policy exceeds 16 KiB.");
  }

  const raw = decoded.toString("utf8");
  parseReviewIntakeContract(raw);
  return raw;
}

export async function checkReviewIntake(
  github: Pick<GitHubReads, "read">,
  url: string,
  cwd: string,
  assessment: string | undefined,
) {
  const snapshot = await openPullSnapshot(github, url);
  let diffBaseSha: string | undefined;
  const intake = await readReviewIntake(github, url, snapshot.target);
  if (intake !== undefined) {
    if (assessment === undefined) {
      throw new Error(
        "This repository requires --assessment FILE. Generate the assessment with publisher pr plan against the PR’s base and head.",
      );
    }

    const plan = await reviewPlan(
      cwd,
      snapshot.target,
      snapshot.head,
      resolve(cwd, assessment),
      intake,
    );
    if (plan.kind !== "review_plan") {
      throw new Error("The PR has no assessable change.");
    }

    const check = checkReviewDescription(plan, snapshot.body);
    if (!check.valid) {
      const remaining = check.omittedWritingFindings;
      const more =
        remaining > 0
          ? ` ${String(remaining)} more writing findings. Run publisher pr plan with --body-file after revising.`
          : "";
      throw new Error(
        `The ${plan.levelName} review description needs changes.\n${check.errors.join("\n")}${more}`,
      );
    }

    diffBaseSha = plan.revision.diffBase;
  }

  const current = await openPullSnapshot(github, url);
  if (
    current.head !== snapshot.head ||
    current.target !== snapshot.target ||
    current.body !== snapshot.body
  ) {
    throw new Error(
      "The PR changed during assessment. Review the current revision and description before retrying.",
    );
  }

  if (diffBaseSha === undefined) {
    return;
  }

  return {
    targetSha: snapshot.target,
    headSha: snapshot.head,
    diffBaseSha,
  };
}
