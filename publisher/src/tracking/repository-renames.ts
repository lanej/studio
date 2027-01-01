import type { DatabaseSync } from "node:sqlite";
import { parseGitHubPR } from "../github/pr-identity.js";
import { sdkTransport, type GitHubTransport } from "../github/sdk.js";

export interface RepositoryRename {
  from: string;
  to: string;
  repositoryId: number;
}

function repositoryName(value: string): string {
  const { owner, repository } = parseGitHubPR(`https://github.com/${value}/pull/1`);
  return `${owner.toLowerCase()}/${repository.toLowerCase()}`;
}

export async function verifyRepositoryRename(
  previous: string,
  current: string,
  repositoryId: number,
  request: GitHubTransport = sdkTransport(),
): Promise<RepositoryRename> {
  const from = repositoryName(previous),
    to = repositoryName(current);
  if (from === to || !Number.isSafeInteger(repositoryId) || repositoryId < 1) {
    throw new Error(
      "Supply distinct repository names and the GitHub repository ID recorded before the rename",
    );
  }

  for (const name of [to, from]) {
    const response = await request({ method: "GET", path: `/repos/${name}` });
    if (response.status !== 200) {
      throw new Error(`GitHub could not verify ${name} (HTTP ${String(response.status)})`);
    }

    const body: unknown = JSON.parse(response.body);
    if (
      typeof body !== "object" ||
      body === null ||
      !("id" in body) ||
      !("full_name" in body) ||
      body.id !== repositoryId ||
      typeof body.full_name !== "string" ||
      body.full_name.toLowerCase() !== to
    ) {
      throw new Error(
        `GitHub did not confirm ${name} resolves to repository ${String(repositoryId)} at ${to}`,
      );
    }
  }
  return { from, to, repositoryId };
}

export function createRepositoryRenameTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS tracked_repository_aliases (
    previous_name TEXT PRIMARY KEY,
    current_name TEXT NOT NULL,
    repository_id INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS tracked_repository_aliases_by_current ON tracked_repository_aliases(current_name);
  CREATE TABLE IF NOT EXISTS tracked_pr_url_aliases (
    previous_url TEXT PRIMARY KEY,
    pr_id TEXT NOT NULL REFERENCES tracked_prs(id)
  ) STRICT`);
}

export function previousRepositoryName(db: DatabaseSync, name: string): string | undefined {
  const row = db
    .prepare("SELECT current_name FROM tracked_repository_aliases WHERE previous_name=?")
    .get(name);
  return typeof row?.["current_name"] === "string" ? row["current_name"] : undefined;
}

export function trackedPRURL(db: DatabaseSync, url: string): string {
  const { owner, repository, pull } = parseGitHubPR(url);
  const name = `${owner.toLowerCase()}/${repository.toLowerCase()}`;
  const normalized = `https://github.com/${name}/pull/${pull}`;
  const row = db
    .prepare(
      `SELECT p.url FROM tracked_pr_url_aliases a JOIN tracked_prs p ON p.id=a.pr_id
    WHERE a.previous_url=?`,
    )
    .get(normalized);
  return typeof row?.["url"] === "string" ? row["url"] : normalized;
}

export function migrateRepositoryRename(db: DatabaseSync, rename: RepositoryRename): number {
  const { from, to, repositoryId } = rename;
  const previous = db
    .prepare("SELECT * FROM tracked_repository_aliases WHERE previous_name=?")
    .get(from);
  if (previous?.["current_name"] === to && previous["repository_id"] === repositoryId) {
    return 0;
  }

  if (
    previous ||
    db.prepare("SELECT 1 FROM tracked_repository_aliases WHERE previous_name=?").get(to)
  ) {
    throw new Error("Repository rename conflicts with a recorded alias");
  }

  if (
    db
      .prepare(
        "SELECT 1 FROM tracked_repository_aliases WHERE current_name IN (?,?) AND repository_id!=?",
      )
      .get(from, to, repositoryId)
  ) {
    throw new Error("Repository rename conflicts with a recorded repository ID");
  }

  const prefix = `https://github.com/${from}/pull/`;
  if (
    db
      .prepare(
        `SELECT 1 FROM managed_issues WHERE
    substr(lower(json_extract(data,'$.prUrl')),1,?)=? OR
    (json_extract(data,'$.ref.provider')='github' AND lower(json_extract(data,'$.ref.project'))=?)
    LIMIT 1`,
      )
      .get(prefix.length, prefix, from)
  ) {
    throw new Error(
      "Managed issues still refer to this repository and require a coordinated issue migration",
    );
  }

  if (
    db
      .prepare(
        `SELECT 1 FROM tracked_prs p WHERE substr(p.url,1,?)=? AND (
    (EXISTS (SELECT 1 FROM merge_entries e WHERE e.pr_id=p.id AND e.state NOT IN ('merged','cancelled'))
     AND NOT (p.tracking_state='archived' AND (SELECT lifecycle FROM pr_observations WHERE pr_id=p.id ORDER BY id DESC LIMIT 1) IS 'merged')) OR
    EXISTS (SELECT 1 FROM merge_operations o WHERE o.pr_id=p.id AND o.state IN ('planned','running','uncertain')) OR
    EXISTS (SELECT 1 FROM repair_attempts r WHERE r.pr_id=p.id AND r.state IN ('queued','running','awaiting_checks','uncertain'))
  ) LIMIT 1`,
      )
      .get(prefix.length, prefix)
  ) {
    throw new Error("Settle active merge and repair work before migrating this repository");
  }

  const target = `https://github.com/${to}/pull/`;
  if (
    db
      .prepare(
        `SELECT 1 FROM tracked_prs source JOIN tracked_prs destination
    ON destination.url=? || substr(source.url,?)
    WHERE substr(source.url,1,?)=? LIMIT 1`,
      )
      .get(target, prefix.length + 1, prefix.length, prefix)
  ) {
    throw new Error(
      "Both URLs are already enrolled for a pull request; resolve the ownership collision before migrating",
    );
  }

  db.prepare(
    `INSERT INTO tracked_pr_url_aliases(previous_url,pr_id)
    SELECT url,id FROM tracked_prs WHERE substr(url,1,?)=?`,
  ).run(prefix.length, prefix);
  const changed = db
    .prepare(`UPDATE tracked_prs SET url=? || substr(url,?) WHERE substr(url,1,?)=?`)
    .run(target, prefix.length + 1, prefix.length, prefix);
  db.prepare("UPDATE tracked_repository_aliases SET current_name=? WHERE current_name=?").run(
    to,
    from,
  );
  db.prepare("INSERT INTO tracked_repository_aliases VALUES(?,?,?)").run(from, to, repositoryId);
  return Number(changed.changes);
}
