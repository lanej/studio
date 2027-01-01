import type { AutomationPolicy, NextStep } from "../repository/contracts.js";
import type { SafeNotice } from "../security/notifications.js";

export const nextStepDefaults: Record<NextStep, string> = {
  owner_review_required: "Review this commit and record readiness for auto-merge",
  ready: "Request merge",
  merge_blocked: "Address the merge blockers",
  merge_uncertain: "Verify the merge outcome",
  merge_conflict: "Resolve the merge conflict",
  checks_failed: "Fix failing checks",
  review_feedback: "Address the review feedback",
  changes_requested: "Address the requested changes",
  review_unavailable: "Verify review status",
  dependencies_pending: "Check the prerequisite PR",
  draft: "Review the draft for readiness",
  pending_review: "Verify the pending review",
  checks_unavailable: "Verify required checks",
  required_check_failed: "Fix the failing check",
  required_check_missing: "Check its status",
};

export function actionNextStep(
  notice: SafeNotice,
  checkRepairAllowed?: boolean,
): NextStep | undefined {
  if (notice.role !== "owner") {
    return undefined;
  }

  switch (notice.kind) {
    case "conflict":
      return "merge_conflict";
    case "check_failed":
      return checkRepairAllowed === true ? "checks_failed" : undefined;
    case "changes_requested":
    case "review_feedback":
      return notice.kind;
    case "checks_completed":
    case "checks_passed":
    case "issue":
    case "merge":
    case "participants":
    case "submission":
    case "update":
      return undefined;
  }
}

export function configuredNextStep(
  nextSteps: AutomationPolicy["nextSteps"],
  state: NextStep,
): string | undefined {
  const prompt = nextSteps?.[state];
  return state === "merge_blocked" && prompt === "Inspect the merge blocker" ? undefined : prompt;
}
