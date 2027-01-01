import { IssueConfigSchema } from "../issues/config.js";
import { Type, type Static } from "typebox";

export enum NotificationState {
  ReviewFeedback = "review_feedback",
  ChecksFailed = "checks_failed",
  MergeConflict = "merge_conflict",
  DependenciesPending = "dependencies_pending",
  OwnerReviewRequired = "owner_review_required",
  Ready = "ready",
  Merged = "merged",
  MergeUncertain = "merge_uncertain",
  MergeBlocked = "merge_blocked",
}

export const stages = ["research", "alpha", "beta", "production"] as const;
export const StageSchema = Type.Union([
  Type.Literal("research"),
  Type.Literal("alpha"),
  Type.Literal("beta"),
  Type.Literal("production"),
]);
const text = Type.String({ maxLength: 1000 });
export const InstructionsSchema = Type.Object(
  {
    review_feedback: Type.Optional(text),
    checks_failed: Type.Optional(text),
    merge_conflict: Type.Optional(text),
    dependencies_pending: Type.Optional(text),
    owner_review_required: Type.Optional(text),
    ready: Type.Optional(text),
    merged: Type.Optional(text),
    merge_uncertain: Type.Optional(text),
    merge_blocked: Type.Optional(text),
  },
  { additionalProperties: false },
);
const nextStepText = Type.String({ minLength: 1, maxLength: 140 });
const NextStepsSchema = Type.Object(
  {
    owner_review_required: Type.Optional(nextStepText),
    ready: Type.Optional(nextStepText),
    merge_blocked: Type.Optional(nextStepText),
    merge_uncertain: Type.Optional(nextStepText),
    merge_conflict: Type.Optional(nextStepText),
    checks_failed: Type.Optional(nextStepText),
    review_feedback: Type.Optional(nextStepText),
    changes_requested: Type.Optional(nextStepText),
    review_unavailable: Type.Optional(nextStepText),
    dependencies_pending: Type.Optional(nextStepText),
    draft: Type.Optional(nextStepText),
    pending_review: Type.Optional(nextStepText),
    checks_unavailable: Type.Optional(nextStepText),
    required_check_failed: Type.Optional(nextStepText),
    required_check_missing: Type.Optional(nextStepText),
  },
  { additionalProperties: false },
);

export type NextStep = keyof Static<typeof NextStepsSchema>;

const checkNames = Type.Array(Type.String({ minLength: 1, maxLength: 100 }), {
  minItems: 1,
  maxItems: 16,
});
export const CheckSubstitutionsSchema = Type.Array(
  Type.Object(
    {
      replace: checkNames,
      require: checkNames,
      base: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
      owner_prs_only: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  { maxItems: 16 },
);

export type CheckSubstitution = Static<typeof CheckSubstitutionsSchema>[number];

const CheckLabelsSchema = Type.Record(
  Type.String({ minLength: 1, maxLength: 300 }),
  Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9 ._()/+-]{0,63}$" }),
  { maxProperties: 50, additionalProperties: false },
);
export const ConfigSchema = Type.Object(
  {
    schema_version: Type.Literal(1),
    issues: Type.Optional(IssueConfigSchema),
    merging: Type.Optional(
      Type.Object(
        {
          auto_merge: Type.Optional(Type.Union([Type.Boolean(), Type.Literal("project_stage")])),
          check_substitutions: Type.Optional(CheckSubstitutionsSchema),
        },
        { additionalProperties: false },
      ),
    ),
    notifications: Type.Optional(
      Type.Object(
        {
          instructions: Type.Optional(InstructionsSchema),
          next_steps: Type.Optional(NextStepsSchema),
          check_labels: Type.Optional(CheckLabelsSchema),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export const AutomationPolicySchema = Type.Object(
  {
    prId: Type.String(),
    root: Type.String(),
    ownerId: Type.String(),
    epoch: Type.Integer(),
    status: Type.Union([Type.Literal("valid"), Type.Literal("missing"), Type.Literal("invalid")]),
    hash: Type.String(),
    stage: Type.Optional(StageSchema),
    autoMerge: Type.Boolean(),
    instructions: InstructionsSchema,
    error: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export const StoredAutomationPolicySchema = Type.Object(
  {
    ...AutomationPolicySchema.properties,
    checkSubstitutions: Type.Optional(CheckSubstitutionsSchema),
    nextSteps: Type.Optional(NextStepsSchema),
    checkLabels: Type.Optional(CheckLabelsSchema),
  },
  { additionalProperties: false },
);

export type AutomationPolicy = Static<typeof StoredAutomationPolicySchema>;

export type Instructions = Static<typeof InstructionsSchema>;

export const defaults: Record<NotificationState, string> = {
  review_feedback:
    "Inspect and address actionable review findings using the installed project guidance.",
  checks_failed: "Inspect the failed run and address the cause using the installed project checks.",
  merge_conflict: "Inspect and resolve the merge conflict using the installed project guidance.",
  dependencies_pending: "Inspect and report the remaining prerequisites.",
  owner_review_required: "Review the current head and record readiness when satisfied.",
  ready:
    "Use the check results in this read. Complete any outstanding task requirements. Use a returned merge command only if the user requested a merge. Report routine status only when requested.",
  merged: "Report completion and perform the configured post-merge follow-up.",
  merge_uncertain: "Inspect reconciliation evidence before retrying the merge.",
  merge_blocked: "Inspect and address the reported merge blocker.",
};
