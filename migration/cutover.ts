import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Command } from "commander";
import { z } from "zod";

const destination = "lanej/studio";
const repositories = {
  indie: destination,
  producer: "lanej/producer",
  publisher: "lanej/publisher",
  copydesk: "lanej/copydesk",
  stagehand: "lanej/worktree-manager",
} as const;
const sha = z.string().regex(/^[0-9a-f]{40}$/u);
const identity = z.object({ id: z.string(), url: z.url() });
const issue = z.object({
  id: z.number().int(),
  node_id: z.string(),
  number: z.number().int(),
  title: z.string(),
  html_url: z.url(),
  state: z.enum(["open", "closed"]),
  comments: z.number().int(),
  labels: z.array(
    z.object({
      name: z.string(),
      color: z.string(),
      description: z.string().nullable(),
    }),
  ),
  milestone: z
    .object({
      title: z.string(),
      due_on: z.string().nullable(),
      description: z.string().nullable(),
    })
    .nullable(),
  assignees: z.array(z.object({ login: z.string() })),
  pull_request: z.unknown().optional(),
});
const pull = z.object({
  number: z.number().int(),
  node_id: z.string(),
  title: z.string(),
  html_url: z.url(),
  state: z.enum(["open", "closed"]),
  draft: z.boolean(),
  head: z.object({ sha, ref: z.string() }),
  base: z.object({ sha, ref: z.string() }),
});
const entry = z.object({
  component: z.enum(["indie", "producer", "publisher", "copydesk", "stagehand"]),
  repository: z.string(),
  nodeId: z.string(),
  branch: z.string(),
  head: sha,
  issues: z.array(issue),
  pulls: z.array(pull),
});
const replay = z.object({
  original: z.url(),
  originalHead: sha,
  result: z.discriminatedUnion("status", [
    z.object({ status: z.literal("ready"), ref: z.string(), commit: sha }),
    z.object({ status: z.literal("blocked"), reason: z.string() }),
  ]),
});
const connection = z.object({
  totalCount: z.number().int(),
  nodes: z.array(z.object({ id: z.string() })),
});
const comment = z.object({
  id: z.string(),
  body: z.string(),
  createdAt: z.string(),
  author: z.object({ login: z.string() }).nullable(),
});
const issueEvidence = z.object({
  body: z.string(),
  comments: connection.extend({ nodes: z.array(comment) }),
  blockedBy: connection,
  blocking: connection,
  subIssues: connection,
  parent: z.object({ id: z.string() }).nullable(),
});

const manifestSchema = z.object({
  version: z.literal(1),
  treeCommit: sha,
  sources: z.array(entry).length(5),
  replays: z.array(replay).default([]),
  issueEvidence: z.record(z.string(), z.string()).default({}),
  candidateCommit: sha.optional(),
});
const journalSchema = z.record(
  z.string(),
  z.discriminatedUnion("status", [
    z.object({ status: z.literal("attempted"), source: z.url() }),
    z.object({ status: z.enum(["observed", "verified"]), url: z.url() }),
  ]),
);
type Entry = z.infer<typeof entry>;
type Manifest = z.infer<typeof manifestSchema>;
type Issue = z.infer<typeof issue>;
type IssueJournal = z.infer<typeof journalSchema>;
type MovedReferences = ReadonlyMap<string, { shorthand: string; url: string }>;

function run(command: string, args: string[], options: { cwd?: string; input?: string; raw?: boolean } = {}): string {
  const result = spawnSync(command, args, {
    ...options,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args[0] ?? ""} failed: ${result.stderr.trim() || String(result.status)}`);
  }
  return options.raw === true ? result.stdout : result.stdout.trim();
}

function gh(path: string): unknown {
  return JSON.parse(run("gh", ["api", "--hostname", "github.com", path]));
}

function post(path: string, body: unknown): unknown {
  return JSON.parse(
    run("gh", ["api", "--hostname", "github.com", "--method", "POST", path, "--input", "-"], {
      input: JSON.stringify(body),
    }),
  );
}

function pages(path: string): unknown[] {
  const records: unknown[] = [];
  const separator = path.includes("?") ? "&" : "?";
  for (let page = 1; ; page++) {
    const chunk = z.array(z.unknown()).parse(gh(`${path}${separator}page=${page}`));
    records.push(...chunk);
    if (chunk.length < 100) return records;
  }
}

function checkInventoryCount(repository: string, issues: Issue[], pulls: z.infer<typeof pull>[]): void {
  const [owner, name] = repository.split("/");
  if (!owner || !name) throw new Error(`Invalid repository: ${repository}`);
  const result = graphql(
    `
      query ($owner: String!, $name: String!) {
        repository(owner: $owner, name: $name) {
          issues {
            totalCount
          }
          open: issues(states: OPEN) {
            totalCount
          }
          pulls: pullRequests {
            totalCount
          }
          openPulls: pullRequests(states: OPEN) {
            totalCount
          }
        }
      }
    `,
    { owner, name },
  );
  const count = z.object({ totalCount: z.number().int() });
  const expected = z
    .object({ repository: z.object({ issues: count, open: count, pulls: count, openPulls: count }) })
    .parse(result).repository;
  const open = issues.filter(({ state }) => state === "open").length;
  if (
    issues.length !== expected.issues.totalCount ||
    open !== expected.open.totalCount ||
    new Set(issues.map(({ node_id }) => node_id)).size !== issues.length
  ) {
    throw new Error(
      `Incomplete issue inventory for ${repository}: received ${issues.length} total and ${open} open; expected ${expected.issues.totalCount} total and ${expected.open.totalCount}`,
    );
  }
  if (
    pulls.length !== expected.pulls.totalCount ||
    pulls.filter(({ state }) => state === "open").length !== expected.openPulls.totalCount ||
    new Set(pulls.map(({ node_id }) => node_id)).size !== pulls.length
  ) {
    throw new Error(`Incomplete pull request inventory for ${repository}`);
  }
}

function graphql(query: string, variables: Record<string, string>): unknown {
  const options = Object.entries(variables).flatMap(([key, value]) => ["-f", `${key}=${value}`]);
  const response: unknown = JSON.parse(
    run("gh", ["api", "--hostname", "github.com", "graphql", "-f", `query=${query}`, ...options]),
  );
  return z.object({ data: z.unknown() }).parse(response).data;
}

function branchHead(repository: string, branch: string): string {
  return z.object({ object: z.object({ sha }) }).parse(gh(`repos/${repository}/git/ref/heads/${branch}`)).object.sha;
}

function openIssues(repository: string): Issue[] {
  return z
    .array(issue)
    .parse(pages(`repos/${repository}/issues?state=open&per_page=100`))
    .filter((record) => record.pull_request === undefined);
}

function verifyNoOpenIssues(incoming: Entry[]): void {
  for (const source of incoming) {
    const [owner, name] = source.repository.split("/");
    if (!owner || !name) throw new Error(`Invalid repository: ${source.repository}`);
    const result = graphql(
      `
        query ($owner: String!, $name: String!) {
          repository(owner: $owner, name: $name) {
            issues(states: OPEN) {
              totalCount
            }
          }
        }
      `,
      { owner, name },
    );
    const { totalCount } = z
      .object({ repository: z.object({ issues: z.object({ totalCount: z.number().int().nonnegative() }) }) })
      .parse(result).repository.issues;
    const issues = openIssues(source.repository);
    if (totalCount !== 0 || issues.length !== 0) {
      const urls = issues.map(({ html_url }) => html_url).join(", ");
      throw new Error(`Open issues remain in ${source.repository} (GraphQL: ${totalCount}, REST: ${issues.length}): ${urls}`);
    }
  }
}

function snapshot(component: Entry["component"], repository: string): Entry {
  const metadata = z
    .object({
      default_branch: z.string(),
      node_id: z.string(),
      visibility: z.literal("public"),
      archived: z.literal(false),
      has_issues: z.literal(true),
    })
    .parse(gh(`repos/${repository}`));
  const head = branchHead(repository, metadata.default_branch);
  const issues = z
    .array(issue)
    .parse(pages(`repos/${repository}/issues?state=all&per_page=100`))
    .filter((record) => record.pull_request === undefined);
  const pulls = z.array(pull).parse(pages(`repos/${repository}/pulls?state=all&per_page=100`));
  checkInventoryCount(repository, issues, pulls);
  if (branchHead(repository, metadata.default_branch) !== head)
    throw new Error(`${repository} advanced during inventory`);
  return {
    component,
    repository,
    nodeId: metadata.node_id,
    branch: metadata.default_branch,
    head,
    issues,
    pulls,
  };
}

function writeJson(path: string, value: unknown): void {
  const temporary = `${path}.new`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o600,
  });
  renameSync(temporary, path);
}

function assembleTree(workspace: string, sources: Entry[]): string {
  const cwd = join(workspace, "history.git");
  run("git", ["init", "--bare", cwd]);
  for (const source of sources) {
    process.stderr.write(`Fetching ${source.repository} at ${source.head}\n`);
    run("git", ["fetch", "--no-tags", `https://github.com/${source.repository}.git`, source.head], { cwd });
  }
  const workTree = `--work-tree=${workspace}`;
  run("git", [workTree, "read-tree", "--empty"], { cwd });
  for (const source of sources) {
    run("git", [workTree, "read-tree", `--prefix=${source.component}/`, source.head], { cwd });
  }
  const tree = run("git", ["write-tree"], { cwd });
  const parents = sources.flatMap(({ head }) => ["-p", head]);
  const commit = run(
    "git",
    [
      "-c",
      "user.name=Studio Cutover",
      "-c",
      "user.email=cutover@users.noreply.github.com",
      "commit-tree",
      tree,
      ...parents,
      "-m",
      "Assemble Studio collection rehearsal",
    ],
    { cwd },
  );
  run("git", ["update-ref", "refs/heads/rehearsal", commit], { cwd });
  return sha.parse(commit);
}

function verifyTree(workspace: string, manifest: Manifest): void {
  const cwd = join(workspace, "history.git");
  for (const source of manifest.sources) {
    run("git", ["merge-base", "--is-ancestor", source.head, manifest.treeCommit], { cwd });
    const original = run("git", ["rev-parse", `${source.head}^{tree}`], {
      cwd,
    });
    const imported = run("git", ["rev-parse", `${manifest.treeCommit}:${source.component}`], { cwd });
    if (original !== imported) throw new Error(`Imported files differ from ${source.repository} at ${source.head}`);
  }
}

function rehearsePulls(
  workspace: string,
  treeCommit: string,
  sources: Entry[],
  integrated: boolean,
): z.infer<typeof replay>[] {
  const cwd = join(workspace, "history.git");
  const workTree = `--work-tree=${workspace}`;
  return sources.flatMap((source) => {
    const open = source.pulls.filter(({ state }) => state === "open");
    const prefix = `refs/studio-cutover/${source.component}`;
    if (open.length > 0) {
      run(
        "git",
        [
          "fetch",
          "--no-tags",
          `https://github.com/${source.repository}.git`,
          ...open.map(({ number }) => `refs/pull/${number}/head:${prefix}/${number}`),
        ],
        { cwd },
      );
    }
    return open.map((record): z.infer<typeof replay> => {
      const original = { original: record.html_url, originalHead: record.head.sha };
      const fetched = run("git", ["rev-parse", `${prefix}/${record.number}`], { cwd });
      if (fetched !== record.head.sha) throw new Error(`Pull request head advanced: ${record.html_url}`);
      if (record.base.ref !== source.branch) {
        return {
          ...original,
          result: { status: "blocked", reason: `PR targets ${record.base.ref}; resolve its base before replay` },
        };
      }
      const base = run("git", ["merge-base", source.head, fetched], { cwd });
      if (integrated) {
        const paths = run("git", ["diff", "--name-only", "-z", base, fetched], { cwd, raw: true }).split("\0");
        if (paths.some((path) => path.startsWith(".github/workflows/"))) {
          return {
            ...original,
            result: {
              status: "blocked",
              reason: "Reconcile relocated workflow paths on the integrated collection base",
            },
          };
        }
      }
      const patch = run(
        "git",
        ["diff", "--binary", "--full-index", "--src-prefix=a/", "--dst-prefix=b/", base, fetched],
        { cwd, raw: true },
      );
      if (patch === "") {
        return { ...original, result: { status: "blocked", reason: "PR has no remaining patch" } };
      }
      run("git", [workTree, "read-tree", treeCommit], { cwd });
      try {
        run("git", [`--git-dir=${cwd}`, workTree, "apply", "--cached", "--3way", `--directory=${source.component}`], {
          cwd: workspace,
          input: patch,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return { ...original, result: { status: "blocked", reason } };
      }
      const tree = run("git", ["write-tree"], { cwd });
      if (tree === run("git", ["rev-parse", `${treeCommit}^{tree}`], { cwd })) {
        return { ...original, result: { status: "blocked", reason: "Changes are already in the collection tree" } };
      }
      const commit = sha.parse(
        run(
          "git",
          [
            "-c",
            "user.name=Studio Cutover",
            "-c",
            "user.email=cutover@users.noreply.github.com",
            "commit-tree",
            tree,
            "-p",
            treeCommit,
            "-m",
            record.title,
            "-m",
            `Original pull request: ${record.html_url}\nOriginal head: ${fetched}`,
          ],
          { cwd },
        ),
      );
      const ref = `refs/heads/review/${source.component}/${record.number}`;
      run("git", ["update-ref", ref, commit], { cwd });
      return { ...original, result: { status: "ready", ref, commit } };
    });
  });
}

function loadManifest(workspace: string): {
  manifest: Manifest;
  digest: string;
} {
  const raw = readFileSync(join(workspace, "manifest.json"), "utf8");
  const manifest = manifestSchema.parse(JSON.parse(raw));
  if (
    manifest.sources.some((source, index) => {
      const expected = Object.entries(repositories)[index];
      return expected === undefined || expected[0] !== source.component || expected[1] !== source.repository;
    })
  )
    throw new Error("Unexpected source repositories or component order");
  return { manifest, digest: createHash("sha256").update(raw).digest("hex") };
}

function historicalIndex(workspace: string, sources: Entry[]): void {
  const lines = ["# Studio collection history"];
  for (const source of sources) {
    lines.push("", `## ${source.component}`, "", "| Kind | Original item | State |", "| --- | --- | --- |");
    const records = [
      ...source.issues.filter(({ state }) => state === "closed").map((record) => ({ ...record, kind: "Issue" })),
      ...source.pulls.map((record) => ({ ...record, kind: "PR" })),
    ].sort((a, b) => a.number - b.number);
    for (const record of records) {
      lines.push(`| ${record.kind} | [${source.repository}#${record.number}](${record.html_url}) | ${record.state} |`);
    }
    lines.push("", `[Historical releases](https://github.com/${source.repository}/releases)`);
  }
  writeFileSync(join(workspace, "history.md"), `${lines.join("\n")}\n`, {
    flag: "wx",
  });
}

function issueFingerprints(
  id: string,
  repository: string,
  references?: MovedReferences,
): { original: string; transferred: string; hasRelationships: boolean } {
  const data = graphql(
    `
      query ($id: ID!) {
        node(id: $id) {
          ... on Issue {
            body
            parent {
              id
            }
            comments(first: 100) {
              totalCount
              nodes {
                id
                body
                createdAt
                author {
                  login
                }
              }
            }
            blockedBy(first: 100) {
              totalCount
              nodes {
                id
              }
            }
            blocking(first: 100) {
              totalCount
              nodes {
                id
              }
            }
            subIssues(first: 100) {
              totalCount
              nodes {
                id
              }
            }
          }
        }
      }
    `,
    { id },
  );
  const evidence = z.object({ node: issueEvidence }).parse(data).node;
  const normalize = ({ totalCount, nodes }: z.infer<typeof connection>): string[] => {
    if (totalCount !== nodes.length) throw new Error(`Issue evidence exceeds one page for ${id}`);
    return nodes.map((node) => node.id).sort();
  };
  const comments = normalize(evidence.comments);
  const relationships = [
    normalize(evidence.blockedBy),
    normalize(evidence.blocking),
    normalize(evidence.subIssues),
  ];
  // GitHub qualifies bare references and updates links to issues moved later in the batch.
  const qualify = (body: string) =>
    body
      .replace(/(?<![\w./-])#(?=[1-9]\d*\b)/gu, `${repository}#`)
      .replace(/\blanej\/studio#(\d+)\b/gu, (text, number: string) => references?.get(number)?.shorthand ?? text)
      .replace(
        /https:\/\/github\.com\/lanej\/studio\/issues\/(\d+)\b/gu,
        (text, number: string) => references?.get(number)?.url ?? text,
      );
  const content = evidence.comments.nodes
    .map(({ author, body, createdAt }) => JSON.stringify([author?.login ?? null, qualify(body), createdAt]))
    .sort();
  const fingerprint = (body: string, values: string[]) =>
    createHash("sha256")
      .update(JSON.stringify([body, evidence.parent?.id ?? null, values, ...relationships]))
      .digest("hex");
  return {
    original: fingerprint(evidence.body, comments),
    transferred: fingerprint(qualify(evidence.body), content),
    hasRelationships: evidence.parent !== null || relationships.some((ids) => ids.length > 0),
  };
}

function plan(workspace: string, candidate?: string): void {
  mkdirSync(workspace);
  const sources = Object.entries(repositories).map(([component, repository]) =>
    snapshot(entry.shape.component.parse(component), repository),
  );
  const treeCommit = assembleTree(workspace, sources);
  let candidateCommit: string | undefined;
  if (candidate !== undefined) {
    const cwd = join(workspace, "history.git");
    if (run("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: candidate }) !== "")
      throw new Error("The integration candidate checkout has uncommitted changes");
    candidateCommit = sha.parse(run("git", ["rev-parse", "HEAD"], { cwd: candidate }));
    run("git", ["fetch", "--no-tags", candidate, candidateCommit], { cwd });
    for (const source of sources) {
      run("git", ["merge-base", "--is-ancestor", source.head, candidateCommit], { cwd });
    }
  }
  const replays = rehearsePulls(workspace, candidateCommit ?? treeCommit, sources, candidateCommit !== undefined);
  const issueEvidence = Object.fromEntries(
    sources
      .slice(1)
      .flatMap(({ repository, issues }) =>
        issues
          .filter(({ state }) => state === "open")
          .map((record) => [record.node_id, issueFingerprints(record.node_id, repository).original]),
      ),
  );
  const manifest = manifestSchema.parse({ version: 1, treeCommit, sources, replays, issueEvidence, candidateCommit });
  verifyTree(workspace, manifest);
  historicalIndex(workspace, sources);
  writeJson(join(workspace, "manifest.json"), manifest);
  const { digest } = loadManifest(workspace);
  console.log(
    JSON.stringify(
      {
        workspace,
        treeCommit,
        candidateCommit,
        blockedPulls: replays.filter(({ result }) => result.status === "blocked").map(({ original }) => original),
        digest,
        sources: sources.map((source) => ({
          component: source.component,
          head: source.head,
          openIssues: source.issues.filter(({ state }) => state === "open").length,
          openPulls: source.pulls.filter(({ state }) => state === "open").length,
        })),
      },
      null,
      2,
    ),
  );
}

function currentIssue(record: Issue): Issue {
  const apiPath = new URL(record.html_url).pathname.slice(1).replace(/^lanej\//u, "repos/lanej/");
  return issue.parse(gh(apiPath));
}

function migrateIssue(record: Issue, destinationId: string): string {
  const before = currentIssue(record);
  if (before.html_url !== record.html_url) {
    issueDestination(before.html_url);
    return before.html_url;
  }
  if (before.node_id !== record.node_id) throw new Error(`Original issue changed identity: ${record.html_url}`);
  const result = graphql(
    "mutation($issue: ID!, $repo: ID!) { transferIssue(input: {issueId: $issue, repositoryId: $repo}) { issue { id url } } }",
    { issue: before.node_id, repo: destinationId },
  );
  const { url } = z.object({ transferIssue: z.object({ issue: identity }) }).parse(result).transferIssue.issue;
  issueDestination(url);
  return url;
}

function componentLabel(source: Entry): string {
  return `component:${source.component}`;
}

function prepareIssueMetadata(sources: Entry[]): void {
  const labelSchema = issue.shape.labels.element;
  const milestoneSchema = issue.shape.milestone.unwrap();
  const labels = new Map(
    z
      .array(labelSchema)
      .parse(pages(`repos/${destination}/labels?per_page=100`))
      .map((label) => [label.name.toLowerCase(), label]),
  );
  const milestones = new Map(
    z
      .array(milestoneSchema)
      .parse(pages(`repos/${destination}/milestones?state=all&per_page=100`))
      .map((milestone) => [milestone.title, milestone]),
  );
  const missingLabels: z.infer<typeof labelSchema>[] = [];
  const missingMilestones: z.infer<typeof milestoneSchema>[] = [];
  for (const source of sources) {
    const records = source.issues.filter(({ state }) => state === "open");
    const wanted = [
      { name: componentLabel(source), color: "bfdadc", description: null },
      ...records.flatMap(({ labels }) => labels),
    ];
    for (const label of wanted) {
      const key = label.name.toLowerCase();
      const existing = labels.get(key);
      if (existing === undefined) {
        labels.set(key, label);
        missingLabels.push(label);
      } else if (
        existing.name !== label.name ||
        existing.color !== label.color ||
        (existing.description ?? "") !== (label.description ?? "")
      ) {
        throw new Error(`Resolve label collision in ${source.repository}: ${label.name}`);
      }
    }
    for (const { milestone } of records) {
      if (!milestone) continue;
      const existing = milestones.get(milestone.title);
      if (existing === undefined) {
        milestones.set(milestone.title, milestone);
        missingMilestones.push(milestone);
      } else if (existing.due_on !== milestone.due_on || existing.description !== milestone.description) {
        throw new Error(`Resolve milestone collision in ${source.repository}: ${milestone.title}`);
      }
    }
  }
  for (const label of missingLabels) {
    post(`repos/${destination}/labels`, { ...label, description: label.description ?? "" });
  }
  for (const milestone of missingMilestones) {
    post(`repos/${destination}/milestones`, {
      title: milestone.title,
      ...(milestone.description === null ? {} : { description: milestone.description }),
      ...(milestone.due_on === null ? {} : { due_on: milestone.due_on }),
    });
  }
}

function issueDestination(url: string): string {
  const match = /^https:\/\/github\.com\/lanej\/studio\/issues\/(\d+)$/u.exec(url);
  if (!match) throw new Error(`Unexpected destination issue URL: ${url}`);
  return `${destination}/issues/${match[1]}`;
}

function movedReferences(incoming: Entry[], journal: IssueJournal): MovedReferences {
  const references = new Map<string, { shorthand: string; url: string }>();
  for (const source of incoming) {
    for (const record of source.issues) {
      const move = journal[record.node_id];
      if (move === undefined || move.status === "attempted") continue;
      const number = issueDestination(move.url).split("/").at(-1);
      if (number === undefined) throw new Error(`Invalid issue transfer evidence: ${move.url}`);
      if (references.has(number)) throw new Error(`Duplicate issue transfer destination: ${move.url}`);
      references.set(number, { shorthand: `${source.repository}#${record.number}`, url: record.html_url });
    }
  }
  return references;
}

function verifyIssueOnce(
  record: Issue,
  source: Entry,
  url: string,
  expectedEvidence: string,
  references: MovedReferences,
): void {
  const actual = issue.parse(gh(`repos/${issueDestination(url)}`));
  const redirected = currentIssue(record);
  const labels = new Set(actual.labels.map(({ name }) => name));
  const assignees = new Set(actual.assignees.map(({ login }) => login));
  if (
    actual.node_id !== redirected.node_id ||
    issueFingerprints(actual.node_id, source.repository, references).transferred !== expectedEvidence ||
    redirected.html_url !== url ||
    actual.title !== record.title ||
    actual.state !== record.state ||
    actual.comments !== record.comments ||
    !labels.has(componentLabel(source)) ||
    record.labels.some(({ name }) => !labels.has(name)) ||
    record.assignees.some(({ login }) => !assignees.has(login)) ||
    (record.milestone !== null &&
      (actual.milestone?.title !== record.milestone.title || actual.milestone.due_on !== record.milestone.due_on))
  ) {
    throw new Error(`Issue metadata or redirect needs reconciliation: ${record.html_url} → ${url}`);
  }
}

function verifyIssue(
  record: Issue,
  source: Entry,
  url: string,
  expectedEvidence: string,
  references: MovedReferences,
): void {
  for (let attempt = 0; ; attempt++) {
    try {
      verifyIssueOnce(record, source, url, expectedEvidence, references);
      return;
    } catch (error) {
      if (attempt === 4) throw error;
      Bun.sleepSync(1_000);
    }
  }
}

const approvalSchema = z.object({
  manifestDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  collectionCommit: sha,
  dotfilesCommit: sha,
  pullRequests: z.array(z.object({ original: z.url(), number: z.number().int().positive(), head: sha })),
});
const transferEvidenceSchema = z.object({
  manifestDigest: z.string(),
  issues: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/u)),
});

function readTransferEvidence(path: string, digest: string): Record<string, string> {
  const evidence = transferEvidenceSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  if (evidence.manifestDigest !== digest) throw new Error("Issue transfer evidence belongs to a different rehearsal");
  return evidence.issues;
}

function verifyPrerequisites(manifest: Manifest, approval: z.infer<typeof approvalSchema>): void {
  const candidate = approval.collectionCommit;
  for (const source of manifest.sources) {
    const history = z
      .object({ status: z.enum(["ahead", "identical", "behind", "diverged"]) })
      .parse(gh(`repos/${destination}/compare/${source.head}...${candidate}`));
    if (history.status !== "ahead" && history.status !== "identical")
      throw new Error(`Published collection does not contain ${source.repository} at ${source.head}`);
  }
  const dotfiles = gh(`repos/lanej/dotfiles/commits/${approval.dotfilesCommit}`);
  if (z.object({ sha }).parse(dotfiles).sha !== approval.dotfilesCommit)
    throw new Error("The reviewed dotfiles revision could not be verified");

  const mapped = new Map(approval.pullRequests.map((record) => [record.original, record]));
  const targetPull = pull.extend({ body: z.string().nullable() });
  const originalCount = manifest.sources.flatMap(({ pulls }) => pulls).filter(({ state }) => state === "open").length;
  if (
    mapped.size !== originalCount ||
    approval.pullRequests.length !== originalCount ||
    new Set(approval.pullRequests.map(({ number }) => number)).size !== originalCount
  ) {
    throw new Error("Each rehearsed open pull request needs one distinct verified continuation");
  }
  for (const source of manifest.sources) {
    const expected = source.pulls.filter(({ state }) => state === "open");
    const live = z.array(pull).parse(pages(`repos/${source.repository}/pulls?state=open&per_page=100`));
    const successors = new Set(approval.pullRequests.map(({ number }) => number));
    const knownOriginals = new Set(expected.map(({ number }) => number));
    for (const record of live) {
      if (!knownOriginals.has(record.number) && (source.component !== "indie" || !successors.has(record.number))) {
        throw new Error(`Open pull request appeared after rehearsal: ${record.html_url}`);
      }
    }
    for (const original of expected) {
      const continuation = mapped.get(original.html_url);
      if (!continuation) throw new Error(`Reconcile ${original.html_url} before moving issues`);
      const actual = targetPull.parse(gh(`repos/${destination}/pulls/${continuation.number}`));
      const preserved = source.component === "indie" && actual.node_id === original.node_id;
      const linkedDraft =
        actual.draft && actual.body?.includes(original.html_url) === true && actual.body.includes(original.head.sha);
      if (
        actual.state !== "open" ||
        actual.head.sha !== continuation.head ||
        actual.base.ref !== manifest.sources[0]?.branch ||
        (!preserved && !linkedDraft)
      ) {
        throw new Error(`Unverified pull request continuation: ${original.html_url} → ${actual.html_url}`);
      }
      if (!preserved) {
        const remoteOriginal = pull.parse(gh(`repos/${source.repository}/pulls/${original.number}`));
        if (remoteOriginal.head.sha !== original.head.sha)
          throw new Error(`Original pull request advanced: ${original.html_url}`);
      }
    }
  }
}

function apply(workspace: string, approvalPath: string): void {
  const { manifest, digest } = loadManifest(workspace);
  const approval = approvalSchema.parse(JSON.parse(readFileSync(approvalPath, "utf8")));
  if (digest !== approval.manifestDigest) throw new Error("The approved manifest digest does not match");
  const publishedCommit = approval.collectionCommit;
  verifyTree(workspace, manifest);
  const [indie, ...incoming] = manifest.sources;
  if (!indie || branchHead(destination, indie.branch) !== sha.parse(publishedCommit)) {
    throw new Error("The supplied collection revision is not the destination branch head");
  }
  const liveDestination = z.object({ node_id: z.string() }).parse(gh(`repos/${destination}`));
  if (liveDestination.node_id !== indie.nodeId) throw new Error("The destination repository changed after rehearsal");
  if (manifest.candidateCommit === undefined)
    throw new Error("Rehearse the integrated collection candidate before moving issues");
  const reviewedTree = run("git", ["rev-parse", `${manifest.candidateCommit}^{tree}`], {
    cwd: join(workspace, "history.git"),
  });
  const remoteTree = z
    .object({ tree: z.object({ sha }) })
    .parse(gh(`repos/${destination}/git/commits/${publishedCommit}`)).tree.sha;
  if (reviewedTree !== remoteTree) throw new Error("Published collection files differ from the rehearsed candidate");
  const publishedTree = z
    .object({ tree: z.array(z.object({ path: z.string(), type: z.string() })) })
    .parse(gh(`repos/${destination}/git/trees/${publishedCommit}`)).tree;
  for (const source of manifest.sources) {
    if (!publishedTree.some(({ path, type }) => path === source.component && type === "tree")) {
      throw new Error(`Missing component in published collection: ${source.component}`);
    }
  }
  for (const source of incoming) {
    if (branchHead(source.repository, source.branch) !== source.head) {
      throw new Error(`${source.repository} advanced after the rehearsal`);
    }
  }
  const journalPath = join(workspace, "issues.json");
  const evidencePath = join(workspace, "transfer-evidence.json");
  const lock = join(workspace, "apply.lock");
  mkdirSync(lock);
  const owner = join(lock, "owner.json");
  try {
    writeJson(owner, { pid: process.pid, started: new Date().toISOString() });
    const journal = existsSync(journalPath) ? journalSchema.parse(JSON.parse(readFileSync(journalPath, "utf8"))) : {};
    const evidence = existsSync(evidencePath) ? readTransferEvidence(evidencePath, digest) : {};
    for (const source of incoming) {
      const expected = new Map(
        source.issues.filter(({ state }) => state === "open").map((record) => [record.node_id, record]),
      );
      for (const record of openIssues(source.repository)) {
        if (JSON.stringify(expected.get(record.node_id)) !== JSON.stringify(record)) {
          throw new Error(`Open issue changed after rehearsal: ${record.html_url}`);
        }
        expected.delete(record.node_id);
      }
      for (const record of expected.values()) {
        const current = currentIssue(record);
        if (current.html_url === record.html_url || current.state !== "open") {
          throw new Error(`Open issue was removed or closed after rehearsal: ${record.html_url}`);
        }
        issueDestination(current.html_url);
        if (journal[record.node_id]?.status === "attempted") {
          journal[record.node_id] = { status: "observed", url: current.html_url };
          writeJson(journalPath, journal);
        }
      }
    }
    verifyPrerequisites(manifest, approval);
    const references = movedReferences(incoming, journal);
    for (const source of incoming) {
      for (const record of source.issues.filter(({ state }) => state === "open")) {
        const current = currentIssue(record);
        const fingerprints = issueFingerprints(current.node_id, source.repository, references);
        if (fingerprints.hasRelationships)
          throw new Error(`Review linked issues before transferring ${record.html_url}`);
        const prior = evidence[record.node_id];
        if (prior === undefined && fingerprints.original !== manifest.issueEvidence[record.node_id])
          throw new Error(`Issue body, comments, or relationships changed: ${record.html_url}`);
        if (prior !== undefined && fingerprints.transferred !== prior)
          throw new Error(`Issue evidence changed before resuming: ${record.html_url}`);
        evidence[record.node_id] = fingerprints.transferred;
      }
    }
    writeJson(evidencePath, { manifestDigest: digest, issues: evidence });
    prepareIssueMetadata(incoming);
    for (const source of incoming) {
      for (const record of source.issues.filter(({ state }) => state === "open")) {
        const expectedEvidence = evidence[record.node_id];
        if (expectedEvidence === undefined) throw new Error(`Missing issue evidence: ${record.html_url}`);
        const prior = journal[record.node_id];
        if (prior?.status === "verified") {
          verifyIssue(record, source, prior.url, expectedEvidence, movedReferences(incoming, journal));
          continue;
        }
        let url: string;
        if (prior?.status === "observed") {
          url = prior.url;
        } else {
          journal[record.node_id] = { status: "attempted", source: record.html_url };
          writeJson(journalPath, journal);
          url = migrateIssue(record, indie.nodeId);
          journal[record.node_id] = { status: "observed", url };
          writeJson(journalPath, journal);
        }
        post(`repos/${issueDestination(url)}/labels`, { labels: [componentLabel(source)] });
        verifyIssue(record, source, url, expectedEvidence, movedReferences(incoming, journal));
        journal[record.node_id] = { status: "verified", url };
        writeJson(journalPath, journal);
      }
    }
    verifyNoOpenIssues(incoming);
    console.log(JSON.stringify(journal, null, 2));
  } finally {
    if (existsSync(owner)) unlinkSync(owner);
    rmdirSync(lock);
  }
}

function verify(workspace: string, approvalPath?: string): void {
  const { manifest, digest } = loadManifest(workspace);
  verifyTree(workspace, manifest);
  const cwd = join(workspace, "history.git");
  for (const { result } of manifest.replays) {
    if (result.status !== "ready") continue;
    if (run("git", ["rev-parse", result.ref], { cwd }) !== result.commit)
      throw new Error(`Replay ref drifted: ${result.ref}`);
    run("git", ["merge-base", "--is-ancestor", manifest.candidateCommit ?? manifest.treeCommit, result.commit], {
      cwd,
    });
  }
  if (approvalPath === undefined) {
    console.log(JSON.stringify({ digest, treeCommit: manifest.treeCommit, verified: "local import and replay refs" }));
    return;
  }
  const approval = approvalSchema.parse(JSON.parse(readFileSync(approvalPath, "utf8")));
  if (approval.manifestDigest !== digest) throw new Error("The approved manifest digest does not match");
  verifyPrerequisites(manifest, approval);
  const journal = journalSchema.parse(JSON.parse(readFileSync(join(workspace, "issues.json"), "utf8")));
  const evidence = readTransferEvidence(join(workspace, "transfer-evidence.json"), digest);
  const incoming = manifest.sources.slice(1);
  const references = movedReferences(incoming, journal);
  let transferred = 0;
  for (const source of incoming) {
    for (const record of source.issues.filter(({ state }) => state === "open")) {
      const receipt = journal[record.node_id];
      const expectedEvidence = evidence[record.node_id];
      if (receipt?.status !== "verified" || expectedEvidence === undefined)
        throw new Error(`No verified receipt for ${record.html_url}`);
      verifyIssue(record, source, receipt.url, expectedEvidence, references);
      transferred++;
    }
  }
  verifyNoOpenIssues(incoming);
  console.log(
    JSON.stringify({
      digest,
      collectionCommit: approval.collectionCommit,
      transferred,
      verified: "issue and pull request records",
    }),
  );
}

const command = new Command().name("bun migration/cutover.ts").description("Rehearse the Studio collection migration");
command
  .command("skill")
  .description("Print migration guidance")
  .option("--topic <name>", "Use the rehearsal or issues topic")
  .action(({ topic }: { topic?: string }) => {
    const topics = {
      rehearsal:
        "# Rehearsal\n\nRun `bun migration/cutover.ts plan --workspace PATH` with an unused directory. Inspect the manifest and Git tree before preparing a cutover candidate.",
      issues:
        "# Issues\n\nApply requires an approval file binding the manifest digest to the published collection revision, reviewed dotfiles revision, and every open pull request continuation.",
    };
    if (topic === undefined) {
      console.log(
        "# Studio collection cutover\n\nInspect all five repositories before transferring issues.\n\n- `bun migration/cutover.ts skill --topic rehearsal`\n- `bun migration/cutover.ts skill --topic issues`",
      );
    } else if (topic === "rehearsal" || topic === "issues") {
      console.log(topics[topic]);
    } else {
      throw new Error(`Unknown topic: ${topic}. Use rehearsal or issues.`);
    }
  });
command
  .command("plan")
  .requiredOption("--workspace <path>")
  .option("--candidate <checkout>", "Rehearse pull requests on the clean integrated collection checkout")
  .action(({ workspace, candidate }: { workspace: string; candidate?: string }) => {
    plan(resolve(workspace), candidate === undefined ? undefined : resolve(candidate));
  });
command
  .command("verify")
  .requiredOption("--workspace <path>")
  .option("--approval <path>", "Verify remote issue and PR records against an approved cutover")
  .action(({ workspace, approval }: { workspace: string; approval?: string }) => {
    verify(resolve(workspace), approval === undefined ? undefined : resolve(approval));
  });
command
  .command("apply")
  .description("Transfer issues after the approved collection and PR continuations are verified")
  .requiredOption("--workspace <path>")
  .requiredOption("--approval <path>")
  .action(({ workspace, approval }: { workspace: string; approval: string }) => {
    apply(resolve(workspace), resolve(approval));
  });

try {
  command.parse();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
