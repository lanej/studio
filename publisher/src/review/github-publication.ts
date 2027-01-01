import { randomUUID } from "node:crypto";
import {
  DiffSide,
  FindingSeverity,
  type ReviewCompleted,
  type ReviewFinding,
} from "../gen/producer/v1/review_pb.js";
import { parseGitHubPR } from "../github/pr-identity.js";
import {
  GitHubHTTPError,
  GitHubRateLimitError,
  githubReads,
  type GitHubReads,
} from "../github/reads.js";
import { githubRecord } from "../github/visibility.js";
import { cleanText } from "../text.js";
import type { ReviewPublicationStore } from "./publication-store.js";

interface PullSnapshot {
  head: string;
  target: string;
  body: string;
}

interface DiffFile {
  path: string;
  previousPath?: string;
  patch: string;
}

type ReviewComment = Record<string, string | number>;

const sha = /^[0-9a-f]{40}$/u;
const maxFindings = 25;

function positiveId(value: unknown): string | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : undefined;
}

function pullPath(url: string): string {
  const { owner, repository, pull } = parseGitHubPR(url);
  return `repos/${owner}/${repository}/pulls/${pull}`;
}

export async function openPullSnapshot(
  github: Pick<GitHubReads, "read">,
  url: string,
): Promise<PullSnapshot> {
  const pr = githubRecord(await github.read(pullPath(url)));
  if (pr["state"] !== "open") {
    throw new Error("Independent review requires an open PR");
  }

  const head = githubRecord(pr["head"])["sha"];
  const target = githubRecord(pr["base"])["sha"];
  if (
    typeof head !== "string" ||
    !sha.test(head) ||
    typeof target !== "string" ||
    !sha.test(target)
  ) {
    throw new Error("GitHub did not provide the exact PR revision");
  }

  const body = pr["body"];
  return { head, target, body: typeof body === "string" ? body : "" };
}

function matchingReview(
  value: unknown,
  marker: string,
  actorId: string,
  head: string,
  url: string,
): string | undefined {
  const review = githubRecord(value);
  const id = positiveId(review["id"]);
  const body = review["body"];
  if (
    id === undefined ||
    typeof body !== "string" ||
    !body.trimEnd().endsWith(marker) ||
    review["state"] !== "COMMENTED" ||
    review["commit_id"] !== head ||
    positiveId(githubRecord(review["user"])["id"]) !== actorId
  ) {
    return undefined;
  }

  return `${url}#pullrequestreview-${id}`;
}

async function recoverReview(
  github: Pick<GitHubReads, "read">,
  url: string,
  marker: string,
  actorId: string,
  head: string,
): Promise<string | undefined> {
  for (let page = 1; page <= 30; page++) {
    const reviews = await github.read(`${pullPath(url)}/reviews?per_page=100&page=${String(page)}`);
    if (!Array.isArray(reviews)) {
      throw new Error("GitHub returned an invalid review list");
    }

    for (const review of reviews) {
      const link = matchingReview(review, marker, actorId, head, url);
      if (link !== undefined) {
        return link;
      }
    }
    if (reviews.length < 100) {
      return undefined;
    }
  }
  return undefined;
}

async function diffFiles(
  github: Pick<GitHubReads, "read">,
  url: string,
  snapshot: PullSnapshot,
  reviewedBase: string | undefined,
): Promise<DiffFile[]> {
  if (reviewedBase === undefined || !sha.test(reviewedBase)) {
    return [];
  }

  const { owner, repository } = parseGitHubPR(url);
  let compare: Record<string, unknown>;
  try {
    compare = githubRecord(
      await github.read(
        `repos/${owner}/${repository}/compare/${snapshot.target}...${snapshot.head}?per_page=1`,
      ),
    );
  } catch (error) {
    if (error instanceof GitHubHTTPError && [404, 422].includes(error.status)) {
      return [];
    }

    throw error instanceof Error
      ? error
      : new Error("Unable to read the reviewed GitHub comparison", { cause: error });
  }
  const items = compare["files"];
  if (githubRecord(compare["merge_base_commit"])["sha"] !== reviewedBase || !Array.isArray(items)) {
    return [];
  }

  const files: DiffFile[] = [];
  for (const value of items) {
    const file = githubRecord(value);
    const path = file["filename"],
      patch = file["patch"],
      previousPath = file["previous_filename"];
    if (typeof path === "string" && typeof patch === "string") {
      files.push({ path, patch, ...(typeof previousPath === "string" ? { previousPath } : {}) });
    }
  }
  return files;
}

function inlineLocation(finding: ReviewFinding, files: DiffFile[]): ReviewComment | undefined {
  const location = finding.location;
  if (location === undefined || location.startLine === 0) {
    return undefined;
  }

  if (location.side !== DiffSide.BASE && location.side !== DiffSide.HEAD) {
    return undefined;
  }

  const base = location.side === DiffSide.BASE;
  const file = files.find(
    (item) => (base ? (item.previousPath ?? item.path) : item.path) === location.path,
  );
  if (file === undefined) {
    return undefined;
  }

  const start = location.startLine,
    end = location.endLine ?? start;
  if (end < start) {
    return undefined;
  }

  let current = 0;
  let hasStart = false;
  let inHunk = false;
  for (const line of file.patch.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(line);
    if (hunk !== null) {
      inHunk = true;
      hasStart = false;
      current = Number(hunk[base ? 1 : 2]);
      continue;
    }

    const kind = line[0];
    if (!inHunk || (kind !== " " && kind !== (base ? "-" : "+"))) {
      continue;
    }

    const side = base ? "LEFT" : "RIGHT";
    const canAnchor = !base || kind === "-";
    if (current === start) {
      hasStart = canAnchor;
    }

    if (current === end && hasStart && canAnchor) {
      return {
        path: file.path,
        line: end,
        side,
        ...(end === start ? {} : { start_line: start, start_side: side }),
      };
    }

    current++;
  }
  return undefined;
}

function literalText(text: string, limit: number): string {
  return cleanText(text, limit)
    .replace(/[&<>"'@:#]/gu, (c) => `&#${String(c.codePointAt(0))};`)
    .replace(/[\\`*_{}[\]()~|!]/gu, "\\$&");
}

export function prepareReview(
  review: ReviewCompleted,
  files: DiffFile[],
): { body: string; comments: ReviewComment[] } {
  if (review.findings.length > maxFindings) {
    throw new Error(
      `Producer returned more than ${String(maxFindings)} findings; inspect the retained review`,
    );
  }

  const comments: ReviewComment[] = [];
  const body = [
    `Independent review of \`${review.reviewedHeadSha}\``,
    "",
    literalText(review.summary, 2000),
  ];
  for (const finding of review.findings) {
    const severity = Object.hasOwn(FindingSeverity, finding.severity)
      ? FindingSeverity[finding.severity]
      : "Finding";
    const text = `**${severity} · ${literalText(finding.title, 180)}**\n\n${literalText(finding.detail, 1000)}`;
    const anchor = inlineLocation(finding, files);
    if (anchor !== undefined) {
      comments.push({ ...anchor, body: text });
    } else {
      const location = finding.location;
      if (location !== undefined) {
        const line = location.startLine === 0 ? "" : `:${String(location.startLine)}`;
        body.push("", `${literalText(location.path, 240)}${line}`);
      }

      body.push("", text);
    }
  }
  return { body: body.join("\n"), comments };
}

export async function recoverPublication(
  store: ReviewPublicationStore,
  id: string,
  github: Pick<GitHubReads, "read">,
): Promise<{ pullRequestUrl: string; reviewedHeadSha: string; reviewUrl: string } | undefined> {
  const attempt = store.find(id);
  if (attempt === undefined) {
    return undefined;
  }

  const { pullRequestUrl, reviewedHeadSha, marker, actorId, rejectedStatus, retryAtMs } = attempt;
  if (retryAtMs !== undefined) {
    store.requireRetryDeadline(retryAtMs);
    return undefined;
  }

  if (rejectedStatus !== undefined) {
    throw new Error(`GitHub rejected this publication (HTTP ${String(rejectedStatus)})`);
  }

  const reviewUrl =
    attempt.reviewUrl ??
    (await recoverReview(github, pullRequestUrl, marker, actorId, reviewedHeadSha));
  if (reviewUrl === undefined) {
    throw new Error("Review publication is unconfirmed; inspect GitHub or retry reconciliation");
  }

  if (attempt.reviewUrl === undefined) {
    store.confirm(id, reviewUrl);
  }

  return { pullRequestUrl, reviewedHeadSha, reviewUrl };
}

export async function publishReview(
  store: ReviewPublicationStore,
  id: string,
  url: string,
  review: ReviewCompleted,
  github: Pick<GitHubReads, "read" | "post"> = githubReads,
): Promise<string> {
  const head = review.reviewedHeadSha;
  if (!sha.test(head)) {
    throw new Error("Producer did not provide a valid reviewed head SHA");
  }

  const receipt = await recoverPublication(store, id, github);
  if (receipt !== undefined) {
    if (receipt.pullRequestUrl !== url || receipt.reviewedHeadSha !== head) {
      throw new Error("Producer review identity conflicts with the saved publication receipt");
    }

    return receipt.reviewUrl;
  }

  const snapshot = await openPullSnapshot(github, url);
  if (snapshot.head !== head) {
    throw new Error("The PR head advanced; request a review of the current head");
  }

  const actorId = positiveId(githubRecord(await github.read("user"))["id"]);
  if (actorId === undefined) {
    throw new Error("GitHub did not identify the publishing account");
  }

  const files = review.findings.some((finding) => finding.location !== undefined)
    ? await diffFiles(github, url, snapshot, review.reviewedBaseSha)
    : [];
  const current = await openPullSnapshot(github, url);
  if (current.head !== head) {
    throw new Error("The PR head advanced; request a review of the current head");
  }

  const { body, comments } = prepareReview(review, current.target === snapshot.target ? files : []);
  const marker = `<!-- publisher-independent-review:${randomUUID()} -->`;
  const attempt = { sent: false };
  try {
    const posted = await github.post(
      `${pullPath(url)}/reviews`,
      { event: "COMMENT", commit_id: head, body: `${body}\n\n${marker}`, comments },
      AbortSignal.timeout(20000),
      () => {
        store.begin(id, url, head, actorId, marker);
        attempt.sent = true;
      },
    );
    const link = matchingReview(posted, marker, actorId, head, url);
    if (link === undefined) {
      throw new Error("GitHub returned incomplete review evidence");
    }

    store.confirm(id, link);
    return link;
  } catch (error) {
    if (!attempt.sent) {
      throw error instanceof Error
        ? error
        : new Error("Review publication could not start", { cause: error });
    }

    if (error instanceof GitHubRateLimitError) {
      store.rateLimited(id, error.retryAtMs);
      throw error;
    }

    if (error instanceof GitHubHTTPError && [401, 403, 404, 422].includes(error.status)) {
      store.reject(id, error.status);
      throw new Error(`GitHub rejected this publication (HTTP ${String(error.status)})`, {
        cause: error,
      });
    }

    throw new Error(
      "Review publication is unconfirmed; retry this command to reconcile with GitHub",
      { cause: error },
    );
  }
}
