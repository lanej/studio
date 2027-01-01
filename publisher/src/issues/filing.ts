import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GitHubHTTPError, GitHubRateLimitError } from "../github/reads.js";
import { GitHubIssueTracker } from "../issue-trackers/github.js";

interface FilingRequest {
  repository: string;
  title: string;
  body: string;
  requestId: string;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export async function fileIssue(
  state: string,
  { repository, title, body, requestId }: FilingRequest,
): Promise<{ url: string; requestId: string }> {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/u.test(repository)) {
    throw new Error("Expected --repo OWNER/REPO on GitHub");
  }

  if (title.trim() === "" || /[\r\n]/u.test(title) || title.includes("\0")) {
    throw new Error("Provide a nonempty, single-line title");
  }

  if (body.trim() === "") {
    throw new Error("The report body is empty");
  }

  if (!/^[\w.-]{1,128}$/u.test(requestId)) {
    throw new Error("Invalid filing request ID");
  }

  const repo = repository.toLowerCase();
  const hash = digest(JSON.stringify([repo, title, body]));
  const marker = `file-${digest(requestId)}`;
  mkdirSync(state, { recursive: true, mode: 0o700 });
  using db = new DatabaseSync(join(state, "issue-filing.sqlite"));
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS filings (
      id TEXT PRIMARY KEY NOT NULL,
      digest TEXT NOT NULL,
      candidate TEXT,
      verified INTEGER NOT NULL DEFAULT 0
    );
  `);
  const lookup = db.prepare("SELECT digest, candidate, verified FROM filings WHERE id = ?");
  const claim = db.prepare("INSERT OR IGNORE INTO filings (id, digest) VALUES (?, ?)");
  const save = db.prepare(
    "UPDATE filings SET candidate = ?, verified = ? WHERE id = ? AND digest = ? AND verified = 0",
  );
  const forget = db.prepare(
    "DELETE FROM filings WHERE id = ? AND digest = ? AND candidate IS NULL AND verified = 0",
  );
  const tracker = new GitHubIssueTracker();
  let row = lookup.get(requestId);
  let url: string | undefined;
  if (row === undefined) {
    const attempt = { claimed: false };
    try {
      url = await tracker.createIssue(
        repo,
        marker,
        title,
        body,
        AbortSignal.timeout(30_000),
        () => {
          attempt.claimed = Number(claim.run(requestId, hash).changes) === 1;
          if (!attempt.claimed) {
            throw new Error("Issue filing request is already recorded");
          }
        },
      );
      save.run(url, 0, requestId, hash);
      row = lookup.get(requestId);
    } catch (error) {
      if (attempt.claimed && error instanceof GitHubRateLimitError) {
        forget.run(requestId, hash);
        throw error;
      }

      if (
        attempt.claimed &&
        error instanceof GitHubHTTPError &&
        [400, 401, 403, 404, 410, 422].includes(error.status)
      ) {
        forget.run(requestId, hash);
        throw new Error(
          `GitHub declined issue filing (HTTP ${String(error.status)}); check repository access and report fields`,
          {
            cause: error,
          },
        );
      }

      row = lookup.get(requestId);
      if (row === undefined) {
        throw error;
      }
    }
  }

  if (row !== undefined) {
    if (row["digest"] !== hash) {
      throw new Error("Filing request ID already belongs to different input");
    }

    if (typeof row["candidate"] === "string") {
      url = row["candidate"];
      if (row["verified"] === 1) {
        return { url, requestId };
      }
    }
  }

  try {
    const signal = AbortSignal.timeout(30_000);
    url ??= await tracker.findCreatedIssue(repo, marker, signal);
    if (url === undefined) {
      throw new Error("GitHub issue is not visible yet");
    }

    await tracker.verifyCreatedIssue(repo, url, marker, title, body, signal);
    save.run(url, 1, requestId, hash);
    return { url, requestId };
  } catch (error) {
    const confirmed = lookup.get(requestId);
    if (
      confirmed?.["digest"] === hash &&
      confirmed["verified"] === 1 &&
      typeof confirmed["candidate"] === "string"
    ) {
      return { url: confirmed["candidate"], requestId };
    }

    throw new Error(
      `Issue filing is unconfirmed. Retry with --request-id ${requestId} and the same report to check GitHub.`,
      {
        cause: error,
      },
    );
  }
}
