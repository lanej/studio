import { actionNotice, renderNotice } from "../security/notifications.js";
import { genericExit, logExcerpt } from "./excerpts.js";
export { compact, logExcerpt } from "./excerpts.js";
import type { Action } from "./types.js";
import { failedCheckConclusion } from "./checks.js";
import { canonicalPR } from "../github/pr-identity.js";
import { matchesFailedJob, verifiedJobFailure } from "./job-logs.js";
import { annotationLogExcerpt, failedCheckAnnotation } from "./check-annotation.js";
import { githubReads } from "../github/reads.js";

export type ReadFailedLog = (
  repository: string,
  run: string,
  job: string,
  signal: AbortSignal,
) => Promise<string>;

interface FailedCheckTarget {
  repository: string;
  checkId: string;
  headSha: string;
  name: string;
  observed: boolean;
  hasSpecificOutput: boolean;
  job?: { run: string; job: string };
}

function failedCheckTarget(action: Action, prUrl: string): FailedCheckTarget | undefined {
  const blocker = action.blocker;
  if (blocker.kind !== "check_failed" && blocker.kind !== "check_results") {
    return undefined;
  }

  const checks =
    blocker.kind === "check_failed"
      ? [
          {
            id: blocker.sourceId,
            headSha: blocker.headSha,
            name: blocker.checkName,
            url: action.evidenceUrl,
            errorOutput: blocker.check?.errorOutput,
          },
        ]
      : blocker.checks.filter((candidate) => failedCheckConclusion(candidate.conclusion));
  if (!/^[a-f0-9]{40}([a-f0-9]{24})?$/u.test(blocker.headSha)) {
    return undefined;
  }

  const repository = new URL(canonicalPR(prUrl)).pathname.split("/").slice(1, 3).join("/");
  let firstObserved: FailedCheckTarget | undefined;
  for (const check of checks) {
    if (check.headSha !== blocker.headSha || !/^run:[1-9][0-9]*$/u.test(check.id)) {
      continue;
    }

    const observed =
      blocker.kind === "check_results" ||
      (blocker.check?.id === check.id &&
        blocker.check.headSha === check.headSha &&
        blocker.check.name === check.name);
    const hasSpecificOutput =
      observed && check.errorOutput !== undefined && !genericExit.test(check.errorOutput);
    const target = {
      repository,
      checkId: check.id,
      headSha: check.headSha,
      name: check.name,
      observed,
      hasSpecificOutput,
    };
    if (observed) {
      firstObserved ??= target;
    }

    const match =
      /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/runs\/([1-9][0-9]*)\/job\/([1-9][0-9]*)$/u.exec(
        check.url,
      );
    if (
      match?.[1]?.toLowerCase() === repository &&
      match[2] !== undefined &&
      match[3] !== undefined
    ) {
      return { ...target, job: { run: match[2], job: match[3] } };
    }
  }
  return firstObserved;
}

export async function readFailureEvidence(
  action: Action,
  prUrl: string,
  signal: AbortSignal,
  reads: Pick<typeof githubReads, "read" | "raw"> = githubReads,
) {
  const target = failedCheckTarget(action, prUrl);
  if (!target) {
    return undefined;
  }

  const identity = { checkId: target.checkId, headSha: target.headSha };
  let wrapper:
    | { checkId: string; headSha: string; source: "job_log"; excerpt: string; step?: string }
    | undefined;
  let verifiedJob: { log: string; metadata: unknown } | undefined;
  let bound = target.observed;
  if (target.job) {
    const expected = { ...target, ...target.job };
    const path = `repos/${target.repository}/actions/jobs/${target.job.job}`;
    try {
      const metadata = await reads.read(path, signal);
      if (matchesFailedJob(metadata, expected)) {
        bound = true;
        verifiedJob = { log: (await reads.raw(`${path}/logs`, {}, signal)).body, metadata };
        const diagnostic = verifiedJobFailure(verifiedJob.log, metadata, expected);
        if (diagnostic) {
          const evidence = { ...identity, source: "job_log" as const, ...diagnostic };
          if (!genericExit.test(diagnostic.excerpt)) {
            return evidence;
          }

          if (!target.hasSpecificOutput) {
            wrapper = evidence;
          }
        }
      }
    } catch {
      // A job-log permission failure can leave the original check's annotations available.
    }
  }

  if (!bound || signal.aborted) {
    return wrapper;
  }

  try {
    const path = `repos/${target.repository}/check-runs/${target.checkId.slice(4)}/annotations?per_page=100`;
    const annotation = failedCheckAnnotation(await reads.read(path, signal));
    if (
      !annotation ||
      (genericExit.test(annotation.excerpt) && (wrapper !== undefined || target.hasSpecificOutput))
    ) {
      return wrapper;
    }

    return {
      ...identity,
      source: "check_annotation" as const,
      ...annotation,
      excerpt:
        verifiedJob === undefined
          ? annotation.excerpt
          : annotationLogExcerpt(verifiedJob.log, annotation.excerpt, verifiedJob.metadata),
    };
  } catch {
    return wrapper;
  }
}

export async function readFailureExcerpt(
  action: Action,
  prUrl: string,
  signal: AbortSignal,
  read?: ReadFailedLog,
): Promise<string | undefined> {
  if (!read) {
    return (await readFailureEvidence(action, prUrl, signal))?.excerpt;
  }

  const target = failedCheckTarget(action, prUrl);
  if (!target?.job) {
    return undefined;
  }

  try {
    return logExcerpt(await read(target.repository, target.job.run, target.job.job, signal));
  } catch {
    return undefined;
  }
}

export function agentMessage(
  action: Action,
  prUrl: string,
  deliveryId: string,
  _excerpt?: string,
  identities: { actions: string[]; messages: string[] } = {
    actions: [],
    messages: [],
  },
): string {
  return renderNotice(actionNotice(action, prUrl), deliveryId, action.id, identities);
}
