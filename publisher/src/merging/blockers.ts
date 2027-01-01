import type { AutomationPolicy, NextStep } from "../repository/contracts.js";
import { nextStepDefaults } from "../notifications/next-steps.js";
import { EntryState, isOwnerAssessmentWait, type MergeEntry } from "./contracts.js";
import { currentMergeChecks } from "./checks.js";
import { executionFinished, failedCheckConclusion } from "../tracking/checks.js";
import type { ObservationInput } from "../tracking/types.js";
import type { CheckBlocker } from "./receipt-types.js";

export function observedCheckBlocker(
  reason: string,
  observation: ObservationInput,
): CheckBlocker | undefined {
  const prefix = /^Waiting for (expected|passing) check: /u.exec(reason);
  if (
    prefix === null ||
    observation.checks.state !== "complete" ||
    observation.workflows?.state !== "complete"
  ) {
    return undefined;
  }

  const name = reason.slice(prefix[0].length);
  if (name === "" || Buffer.byteLength(name) > 300) {
    return undefined;
  }

  const matches = currentMergeChecks(observation).filter(
    (check) => check.name === name && check.headSha === observation.headSha,
  );
  if (prefix[1] === "expected" && matches.length === 0) {
    return { name, status: "missing" };
  }

  if (
    prefix[1] === "passing" &&
    matches.some((check) => executionFinished(check) && failedCheckConclusion(check.conclusion))
  ) {
    return { name, status: "failed" };
  }

  return undefined;
}

export function mergeBlocker(
  reason: string,
  conflicting = false,
  check?: CheckBlocker,
  labels?: AutomationPolicy["checkLabels"],
): [NextStep, string] {
  if (conflicting) {
    return ["merge_conflict", "Merge conflict"];
  }

  const label =
    check !== undefined && labels !== undefined && Object.hasOwn(labels, check.name)
      ? labels[check.name]
      : undefined;
  if (label !== undefined && check !== undefined) {
    const checkName = `Required check \`${label}\``;

    return check.status === "failed"
      ? ["required_check_failed", `${checkName} failed`]
      : ["required_check_missing", `${checkName} has not reported`];
  }

  switch (reason) {
    case "Review feedback requires owner assessment":
      return ["review_feedback", reason];
    case "review changes requested":
    case "GitHub review gate: CHANGES_REQUESTED":
      return ["changes_requested", "Reviewer requested changes"];
    case "dependency requirements remain":
      return ["dependencies_pending", "A prerequisite PR has not merged or needs preparation"];
    case "draft":
    case "PR is a draft":
      return ["draft", "PR is a draft"];
    case "A pending review must be submitted or dismissed":
      return ["pending_review", "A review is pending"];
    case "Complete check evidence is required":
      return ["checks_unavailable", "Required check evidence is incomplete"];
    case "Complete review evidence is required":
      return ["review_unavailable", "Review status is unavailable"];
    case "Mergeability is not confirmed":
      return ["merge_blocked", "Mergeability is unconfirmed"];
    case "awaiting review":
    case "GitHub review gate: REVIEW_REQUIRED":
      return ["merge_blocked", "GitHub requires review approval"];
    case "GitHub merge gate: BLOCKED":
      return ["merge_blocked", "GitHub reports an unmet merge requirement"];
    case "GitHub merge gate: BEHIND":
      return ["merge_blocked", "PR branch is behind its base"];
    case "Repository requires GitHub merge queue; direct merging is disabled":
      return ["merge_blocked", "GitHub requires its merge queue"];
    case "Multiple preparation profiles require an owner-composed recipe":
      return ["merge_blocked", "Multiple preparation profiles need a combined recipe"];
    case "PR or dependency context changed since the merge notice":
    case "Check policy changed after receipt authorization":
    case "Head, target, ownership, or review feedback changed":
    case "Check policy changed; owner readiness required":
    case "PR changed; waiting for current evidence":
      return ["merge_blocked", "Merge evidence changed"];
    case "PR closed without a confirmed merge":
      return ["merge_blocked", "PR closed without a confirmed merge"];
    case "Owner must declare expected checks or explicit no CI":
      return ["merge_blocked", "Expected checks are undeclared"];
    case "merge policy is paused or already busy":
      return ["merge_blocked", "Merge workflow is paused or busy"];
    default:
      break;
  }

  if (
    reason.startsWith("Waiting for native stack predecessor:") ||
    reason.startsWith("Waiting for prerequisite ")
  ) {
    return ["dependencies_pending", "A prerequisite PR has not merged"];
  }

  if (reason.startsWith("Prerequisite has no confirmed merge commit:")) {
    return ["dependencies_pending", "A prerequisite merge commit is unconfirmed"];
  }

  if (reason.startsWith("Waiting for expected check:")) {
    return ["merge_blocked", "A required check has not reported"];
  }

  if (
    reason.startsWith("Waiting for passing check:") ||
    reason.startsWith("Waiting for passing test-merge status:")
  ) {
    return ["merge_blocked", "A required check has not passed"];
  }

  if (reason.startsWith("Repository does not allow ") && reason.endsWith(" merging")) {
    return ["merge_blocked", "GitHub disallows the selected merge method"];
  }

  return ["merge_blocked", "Blocker details unavailable"];
}

export function blockerPrompt(
  state: NextStep,
  configured: (key: NextStep) => string | undefined,
): string {
  const specific = configured(state);
  if (specific !== undefined) {
    return specific;
  }

  if (
    state === "merge_conflict" ||
    state === "review_feedback" ||
    state === "required_check_failed" ||
    state === "required_check_missing"
  ) {
    return nextStepDefaults[state];
  }

  const general = configured("merge_blocked");

  return general === undefined || general === nextStepDefaults.merge_blocked
    ? nextStepDefaults[state]
    : general;
}

export function activeBlocker(entry: MergeEntry | undefined): string | undefined {
  if (entry === undefined) {
    return undefined;
  }

  if (entry.state === EntryState.WaitingOwner && !isOwnerAssessmentWait(entry)) {
    return entry.detail;
  }

  if (
    entry.state === EntryState.Blocked &&
    entry.detail.startsWith("Prerequisite has no confirmed merge commit:")
  ) {
    return entry.detail;
  }

  return undefined;
}
