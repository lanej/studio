import { create, toJson } from "@bufbuild/protobuf";
import { record } from "../api/codec.js";
import {
  DomainCheckRecordSchema,
  type DomainCheckRecord,
} from "../gen/octomanager/v2/domain_pb.js";
import type { NotificationItem } from "../gen/octomanager/v2/notifications_pb.js";
import {
  EvidenceAssessmentSchema,
  CheckWatchState,
  FailureEvidenceSource,
  type EvidenceAssessment,
} from "../gen/octomanager/v2/tracking_pb.js";
import { failedCheckConclusion } from "../tracking/checks.js";
import { exceptionHeader } from "../tracking/excerpts.js";

function durationLabel(ms: bigint): string {
  if (ms === 0n) {
    return "0s";
  }

  if (ms < 1000n) {
    return `${String(ms)}ms`;
  }

  const parts: string[] = [];
  const hours = ms / 3_600_000n;
  const minutes = (ms / 60_000n) % 60n;
  if (hours > 0n) {
    parts.push(`${String(hours)}h`);
  }

  if (minutes > 0n) {
    parts.push(`${String(minutes)}m`);
  }

  const seconds = Number(ms % 60_000n) / 1000;
  if (seconds > 0) {
    parts.push(`${String(seconds)}s`);
  }

  return parts.join(" ");
}

export function checkRow(check: DomainCheckRecord, head: string) {
  const row: Record<string, string> = {};
  if (check.id !== undefined && check.id !== "") {
    row["id"] = check.id;
  }

  if (check.name !== undefined && check.name !== "") {
    row["name"] = check.name;
  }

  if (check.conclusion !== undefined && check.conclusion !== "") {
    row["conclusion"] = check.conclusion;
  } else if (check.status !== undefined && check.status !== "") {
    row["status"] = check.status;
  }

  if (check.durationMs !== undefined && check.durationMs >= 0n) {
    row["duration"] = durationLabel(check.durationMs);
  }

  if (check.headSha !== undefined && check.headSha !== "" && check.headSha !== head) {
    row["headSha"] = check.headSha;
  }

  if (check.workflowRunAttempt !== undefined) {
    row["workflowRunAttempt"] = check.workflowRunAttempt.toString();
  }

  if (check.url !== undefined && check.url !== "") {
    row["url"] = check.url;
  }

  return row;
}

function annotationDetails(assessment: EvidenceAssessment, excerpt: string) {
  const { untrustedFailurePath: path, failureLine: line, failureEndLine: end } = assessment;
  if (path === undefined || path === "") {
    return { errorOutput: excerpt };
  }

  if (line === undefined || line < 1) {
    return { errorOutput: excerpt, location: path };
  }

  const location = `${path}:${String(line)}`;
  if (end !== undefined && end > line) {
    return { errorOutput: excerpt, location: `${location}-${String(end)}` };
  }

  // An exception followed only by its annotated source frame can point to the same location twice.
  const [header, frame, extra] = excerpt.split("\n", 3);
  const match = /^at ([^()\r\n]+):([1-9]\d*):[1-9]\d*$/u.exec(frame ?? "");
  const framePath = match?.[1];
  const sameFile =
    framePath === path || (framePath?.startsWith("/") === true && framePath.endsWith(`/${path}`));
  if (
    extra === undefined &&
    header !== undefined &&
    exceptionHeader.test(header) &&
    sameFile &&
    match?.[2] === String(line)
  ) {
    return { errorOutput: header, location };
  }

  return { errorOutput: excerpt, location };
}

export function failureRow(
  check: DomainCheckRecord,
  assessment: EvidenceAssessment | undefined,
  head: string,
) {
  const row = checkRow(check, head);
  if (
    assessment?.untrustedFailureExcerpt !== undefined &&
    check.id !== undefined &&
    assessment.failedCheckId === check.id &&
    head !== "" &&
    assessment.headSha === head &&
    assessment.headSha === check.headSha
  ) {
    const errorOutput = assessment.untrustedFailureExcerpt;
    if (assessment.failureSource === FailureEvidenceSource.CHECK_ANNOTATION) {
      return {
        ...row,
        errorSource: "check_annotation",
        ...annotationDetails(assessment, errorOutput),
      };
    }

    if (
      assessment.failureSource === undefined ||
      assessment.failureSource === FailureEvidenceSource.JOB_LOG
    ) {
      return {
        ...row,
        errorSource: "job_log",
        errorOutput,
        ...(assessment.untrustedFailedStep === undefined
          ? {}
          : { failedStep: assessment.untrustedFailedStep }),
      };
    }
  }

  return check.errorOutput === undefined
    ? { ...row, errorSource: "unavailable" }
    : { ...row, errorSource: "check_output", errorOutput: check.errorOutput };
}

export function assessmentAdvice(assessment: EvidenceAssessment | undefined) {
  if (assessment === undefined) {
    return undefined;
  }

  const advice = record(toJson(EvidenceAssessmentSchema, assessment));
  delete advice["untrustedFailureExcerpt"];
  delete advice["untrustedFailedStep"];
  delete advice["failedCheckId"];
  delete advice["failureSource"];
  delete advice["untrustedFailurePath"];
  delete advice["failureLine"];
  delete advice["failureEndLine"];
  return advice;
}

export function failedCheckItem(item: NotificationItem) {
  if (!item.applicable || item.source.case !== "action") {
    return undefined;
  }

  const { action, assessment } = item.source.value;
  if (!action) {
    return undefined;
  }

  const { blocker } = action;
  let checks: Record<string, unknown>[];
  let head: string;
  if (blocker.case === "checkFailed") {
    const failure = blocker.value;
    head = failure.headSha;
    const captured = failure.check;
    const check =
      captured?.id === failure.sourceId && captured.headSha === head
        ? captured
        : create(DomainCheckRecordSchema, {
            id: failure.sourceId,
            name: failure.checkName,
            headSha: head,
            url: action.evidenceUrl,
          });
    checks = [failureRow(check, assessment, head)];
  } else if (
    blocker.case === "checkResults" &&
    blocker.value.state === CheckWatchState.COMPLETED &&
    blocker.value.checks.some((check) => failedCheckConclusion(check.conclusion ?? ""))
  ) {
    head = blocker.value.headSha;
    checks = blocker.value.checks.map((check) =>
      failedCheckConclusion(check.conclusion ?? "")
        ? failureRow(check, assessment, head)
        : checkRow(check, head),
    );
  } else {
    return undefined;
  }

  const advice = assessmentAdvice(assessment);

  return {
    status: "failed",
    summary: item.summary,
    prUrl: item.prUrl,
    head,
    checks,
    actionId: action.id,
    itemId: item.id,
    acknowledgedAtMs: item.acknowledgedAtMs?.toString(),
    ...(advice === undefined ? {} : { assessment: advice }),
  };
}
