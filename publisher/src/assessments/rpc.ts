import {
  AssessmentState,
  AssessmentDisposition,
  FailureEvidenceSource,
} from "../gen/octomanager/v2/tracking_pb.js";
import type { Assessment, AssessmentResult } from "./contracts.js";

const states: Record<Assessment["state"], AssessmentState> = {
  pending: AssessmentState.PENDING,
  running: AssessmentState.RUNNING,
  completed: AssessmentState.COMPLETED,
  failed: AssessmentState.FAILED,
  interrupted: AssessmentState.INTERRUPTED,
  superseded: AssessmentState.SUPERSEDED,
};
const dispositions: Record<AssessmentResult["disposition"], AssessmentDisposition> = {
  potential_change: AssessmentDisposition.POTENTIAL_CHANGE,
  no_change_suggested: AssessmentDisposition.NO_CHANGE_SUGGESTED,
  insufficient_context: AssessmentDisposition.INSUFFICIENT_CONTEXT,
};

export function wireAssessment(item: Assessment, full = false) {
  return {
    id: item.id,
    actionId: item.input.actionId,
    state: states[item.state],
    headSha: /^[a-f0-9]{40,64}$/u.test(item.input.headSha) ? item.input.headSha : "",
    policyVersion: item.input.policyVersion,
    history: item.history.map((entry) => ({
      state: states[entry.state],
      atMs: BigInt(entry.at),
    })),
    truncated: item.input.truncated,
    createdAtMs: BigInt(item.createdAt),
    updatedAtMs: BigInt(item.updatedAt),
    ...(full
      ? {
          untrustedEvidence: item.input.evidence,
          ...(item.failure?.headSha === item.input.headSha
            ? {
                failedCheckId: item.failure.checkId,
                untrustedFailureExcerpt: item.failure.excerpt,
                failureSource:
                  item.failure.source === "check_annotation"
                    ? FailureEvidenceSource.CHECK_ANNOTATION
                    : FailureEvidenceSource.JOB_LOG,
                ...(item.failure.path === undefined
                  ? {}
                  : { untrustedFailurePath: item.failure.path }),
                ...(item.failure.line === undefined ? {} : { failureLine: item.failure.line }),
                ...(item.failure.endLine === undefined
                  ? {}
                  : { failureEndLine: item.failure.endLine }),
                ...(item.failure.step === undefined
                  ? {}
                  : { untrustedFailedStep: item.failure.step }),
              }
            : {}),
          ...(!item.result
            ? {}
            : {
                disposition: dispositions[item.result.disposition],
                untrustedAnalysis: item.result.analysis,
              }),
        }
      : {}),
  };
}
