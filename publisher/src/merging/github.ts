import { mergeProgress, type MergeProgress } from "./async-merge.js";
import { Type, type Static } from "typebox";
import { githubReads } from "../github/reads.js";
import { GitHubObservationChangedError, readObservation } from "../tracking/github.js";
import { canonicalPR } from "../github/pr-identity.js";
import type { ObservationInput } from "../tracking/types.js";
import { checked, Sha, type MergeEntry } from "./contracts.js";
import { mergeStatusContext } from "./checks.js";
const CommitOID = Type.Object({ oid: Sha });
const MergeStatus = Type.Object({
  context: Type.String(),
  state: Type.String(),
  creator: Type.Union([
    Type.Object({ __typename: Type.String(), login: Type.String() }),
    Type.Null(),
  ]),
});
const PotentialMergeCommit = Type.Object({
  parents: Type.Object({ nodes: Type.Array(CommitOID) }),
  status: Type.Union([
    Type.Record(Type.String(), Type.Union([MergeStatus, Type.Null()])),
    Type.Null(),
  ]),
});
const GateSchema = Type.Object({
  potentialMergeCommit: Type.Optional(Type.Union([PotentialMergeCommit, Type.Null()])),
  stack: Type.Optional(
    Type.Union([
      Type.Null(),
      Type.Object({
        baseRefName: Type.String(),
        entries: Type.Object({
          nodes: Type.Array(
            Type.Object({
              pullRequest: Type.Object({
                url: Type.String(),
                state: Type.String(),
              }),
            }),
          ),
          pageInfo: Type.Object({ hasNextPage: Type.Boolean() }),
        }),
      }),
    ]),
  ),
  headRefOid: Sha,
  baseRefName: Type.String(),
  baseRefOid: Sha,
  merged: Type.Boolean(),
  state: Type.String(),
  isDraft: Type.Boolean(),
  mergeable: Type.String(),
  mergeStateStatus: Type.String(),
  reviewDecision: Type.Union([Type.String(), Type.Null()]),
  mergeCommit: Type.Union([Type.Object({ oid: Sha }), Type.Null()]),
  baseRef: Type.Union([
    Type.Object({
      target: Type.Object({ oid: Sha }),
      branchProtectionRule: Type.Union([
        Type.Object({ requiredStatusCheckContexts: Type.Array(Type.String()) }),
        Type.Null(),
      ]),
    }),
    Type.Null(),
  ]),
});
const RepoSchema = Type.Object({
  squashMergeAllowed: Type.Boolean(),
  mergeCommitAllowed: Type.Boolean(),
  rebaseMergeAllowed: Type.Boolean(),
  pullRequest: GateSchema,
});
const RulesSchema = Type.Array(
  Type.Object({
    type: Type.String(),
    parameters: Type.Optional(
      Type.Object({
        required_status_checks: Type.Optional(Type.Array(Type.Object({ context: Type.String() }))),
      }),
    ),
  }),
);

export interface MergeSnapshot {
  observation: ObservationInput;
  draft: boolean;
  gate: string;
  review: string | null;
  required: string[];
  queueRequired: boolean;
  methods: MergeEntry["method"][];
  mergeCommit?: string;
  nativePrerequisites?: string[];
  passingMergeStatuses?: string[];
}

export interface MergeProvider {
  readiness?(
    url: string,
    observation: ObservationInput,
    signal: AbortSignal,
    expectedChecks?: readonly string[],
  ): Promise<MergeSnapshot>;
  inspect(
    url: string,
    signal: AbortSignal,
    expectedChecks?: readonly string[],
  ): Promise<MergeSnapshot>;
  merge(
    url: string,
    head: string,
    method: MergeEntry["method"],
    signal: AbortSignal,
    beforeSend: () => void,
  ): Promise<string | MergeProgress>;
  result?(url: string, requestId: string, signal: AbortSignal): Promise<MergeProgress>;
}

function location(url: string) {
  const [, owner, repo, , number] = new URL(canonicalPR(url)).pathname.split("/");
  if (owner === undefined || repo === undefined || number === undefined) {
    throw new Error("Invalid PR location");
  }

  return { owner, repo, number, root: `repos/${owner}/${repo}` };
}

export async function readMergeReadiness(
  url: string,
  observation: ObservationInput,
  signal: AbortSignal,
  reads: Pick<typeof githubReads, "query" | "read"> = githubReads,
  expectedChecks: readonly string[] = [],
): Promise<MergeSnapshot> {
  const { owner, repo, number, root } = location(url);
  const contexts = [...new Set(expectedChecks.map(mergeStatusContext))].filter(
    (context): context is string => context !== undefined && context !== "",
  );
  const statusFields = contexts.map(
    (context, index) =>
      `s${String(index)}: context(name:${JSON.stringify(context)}) { context state creator { __typename login } }`,
  );
  const potentialMerge =
    statusFields.length > 0
      ? `potentialMergeCommit { parents(first:3) { nodes { oid } } status { ${statusFields.join(" ")} } }`
      : "";
  const query = `query { repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(repo)}) { squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed pullRequest(number:${number}) { stack { baseRefName entries(first:50) { nodes { pullRequest { url state } } pageInfo { hasNextPage } } } ${potentialMerge} headRefOid baseRefName baseRefOid merged state isDraft mergeable mergeStateStatus reviewDecision mergeCommit { oid } baseRef { target { oid } branchProtectionRule { requiredStatusCheckContexts } } } } }`;
  const result = await reads.query(query, signal);
  if (result.errors.length > 0) {
    throw new Error("Merge eligibility unavailable");
  }

  const repository = checked(RepoSchema, result.data["repository"]),
    pr = repository.pullRequest;
  const lifecycle = pr.merged ? "merged" : pr.state === "OPEN" ? "open" : "closed";
  const mergeability =
    pr.mergeable === "MERGEABLE"
      ? "mergeable"
      : pr.mergeable === "CONFLICTING"
        ? "conflicting"
        : "unknown";
  if (
    !["OPEN", "CLOSED", "MERGED"].includes(pr.state) ||
    !["MERGEABLE", "CONFLICTING", "UNKNOWN"].includes(pr.mergeable)
  ) {
    throw new Error("Merge eligibility unavailable");
  }

  if (
    lifecycle !== observation.lifecycle ||
    (lifecycle === "open" && mergeability !== observation.mergeability) ||
    pr.headRefOid !== observation.headSha ||
    (pr.baseRefName !== observation.targetBase?.ref && observation.lifecycle === "open") ||
    (pr.baseRef?.target.oid !== observation.targetBase?.sha && observation.lifecycle === "open")
  ) {
    throw new GitHubObservationChangedError();
  }

  const testCommit = pr.potentialMergeCommit;
  const parents = testCommit?.parents.nodes;
  const passingMergeStatuses =
    lifecycle === "open" &&
    parents?.length === 2 &&
    parents[0]?.oid === observation.targetBase?.sha &&
    parents[1]?.oid === observation.headSha
      ? contexts.filter((context, index) => {
          const status = testCommit?.status?.[`s${String(index)}`];

          return (
            status?.context === context &&
            status.state === "SUCCESS" &&
            status.creator?.__typename === "Bot" &&
            status.creator.login === "github-actions"
          );
        })
      : [];
  const rules =
    lifecycle === "open"
      ? checked(
          RulesSchema,
          await reads.read(`${root}/rules/branches/${encodeURIComponent(pr.baseRefName)}`, signal),
        )
      : [];
  const nativePrerequisites: string[] = [];
  if (lifecycle === "open" && pr.stack !== undefined && pr.stack !== null) {
    if (pr.stack.entries.pageInfo.hasNextPage) {
      throw new Error("Native stack exceeds bounded inspection; owner intervention required");
    }

    let found = false;
    for (const entry of pr.stack.entries.nodes) {
      if (entry.pullRequest.url === canonicalPR(url)) {
        found = true;
        break;
      }

      if (entry.pullRequest.state === "OPEN") {
        nativePrerequisites.push(entry.pullRequest.url);
      }
    }
    if (!found) {
      throw new Error("Current PR missing from native stack evidence");
    }

    if (nativePrerequisites.length === 0 && pr.baseRefName !== pr.stack.baseRefName) {
      throw new Error("Native stack target branch has not settled");
    }
  }

  const methods: MergeEntry["method"][] = [];
  if (repository.squashMergeAllowed) {
    methods.push("squash");
  }

  if (repository.mergeCommitAllowed) {
    methods.push("merge");
  }

  if (repository.rebaseMergeAllowed) {
    methods.push("rebase");
  }

  return {
    observation,
    nativePrerequisites,
    ...(contexts.length === 0 ? {} : { passingMergeStatuses }),
    draft: pr.isDraft,
    gate: pr.mergeStateStatus,
    review: pr.reviewDecision,
    required: [
      ...new Set([
        ...(pr.baseRef?.branchProtectionRule?.requiredStatusCheckContexts ?? []),
        ...rules.flatMap((rule) =>
          rule.type === "required_status_checks"
            ? (rule.parameters?.required_status_checks?.map((check) => check.context) ?? [])
            : [],
        ),
      ]),
    ],
    queueRequired: rules.some((rule) => rule.type === "merge_queue"),
    methods,
    ...(pr.merged && pr.mergeCommit !== null ? { mergeCommit: pr.mergeCommit.oid } : {}),
  };
}

export const mergeProvider: MergeProvider = {
  readiness(url, observation, signal, expectedChecks) {
    return readMergeReadiness(url, observation, signal, githubReads, expectedChecks);
  },
  async inspect(url, signal, expectedChecks) {
    return readMergeReadiness(
      url,
      await readObservation(url, signal),
      signal,
      githubReads,
      expectedChecks,
    );
  },
  async merge(url, head, method, signal, beforeSend) {
    const { root, number } = location(url);

    return mergeProgress(
      await githubReads.write(
        `${root}/pulls/${number}/merge-async`,
        {
          sha: head,
          merge_method: method,
          merge_action: "direct_merge",
          bypass_rules: false,
        },
        signal,
        beforeSend,
      ),
    );
  },
  async result(url, requestId, signal) {
    const { root, number } = location(url);

    return mergeProgress(
      await githubReads.read(
        `${root}/pulls/${number}/merge-async/${encodeURIComponent(requestId)}`,
        signal,
      ),
      requestId,
    );
  },
};

export type GitHubGate = Static<typeof GateSchema>;
