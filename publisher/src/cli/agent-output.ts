import type { Capability, ParsedCommand } from "./contracts.js";
import { fields } from "./projection.js";
import type { Projection } from "./projection.js";
import { applicationOutputs } from "./application-output.js";
import { trackingOutputs } from "../tracking/agent-output.js";
import { subscriptionsOutputs } from "../tracking/subscriptions-output.js";
import { issueOutputs } from "../issues/agent-output.js";
import { mergingOutputs } from "../merging/agent-output.js";
import { notificationOutputs } from "../notifications/agent-output.js";
import { repairOutputs } from "../repairs/agent-output.js";
import { activityOutputs } from "../activity/agent-output.js";
import { historyOutputs } from "../submissions/agent-output.js";
import { publicationOutputs } from "../publication/agent-output.js";

const outputs: Record<Capability, Readonly<Record<string, Projection>>> = {
  application: applicationOutputs,
  tracking: trackingOutputs,
  subscriptions: subscriptionsOutputs,
  issues: issueOutputs,
  merging: mergingOutputs,
  notifications: notificationOutputs,
  repairs: repairOutputs,
  activity: activityOutputs,
  diagnostics: Object.fromEntries(
    ["diagnostics-capture", "diagnostics-show", "diagnostics-stop"].map((command) => [
      command,
      fields([
        "id",
        "requestId",
        "state",
        "startedAtMs",
        "endedAtMs",
        "durationMs",
        "artifactPath",
        "detail",
        "report",
      ]),
    ]),
  ),
  history: historyOutputs,
  review: {
    "review-request": fields(["reviewId", "pullRequestUrl"]),
    "review-status": fields([
      "reviewId",
      "pullRequestUrl",
      "state",
      "reviewedHeadSha",
      "findings",
      "reason",
    ]),
    "review-publish": fields(["reviewId", "pullRequestUrl", "reviewedHeadSha", "reviewUrl"]),
  },
  publication: publicationOutputs,
};

export const agentOutputExceptions: Readonly<Record<string, string>> = {
  skill: "Bundled Markdown workflow guidance",
  serve: "Long-running server readiness protocol",
  lifecycle: "Version 1 native activation evidence protocol",
  dashboard: "Interactive terminal application",
  login: "Interactive authentication",
  "codex-hook": "Codex hook protocol",
  read: "Complete evidence and scoped instructions through readOutput",
  "pr init": "Local contract paths and initialization status",
  "pr refresh": "Local guidance derivation result",
  "pr instructions": "Repository-authored Markdown instructions",
  "pr validate": "Draft validation result and findings",
  "pr plan": "Pinned local review briefing or complete advisory plan",
  "pr evidence-init": "Seed contributor or repository evidence policy",
  "pr evidence": "Versioned evidence manifest and rendered tables for a pinned review",
  "publication-request": "Binary publication request and receipt protocol",
};

export function agentProjection(
  parsed: Pick<ParsedCommand, "capability" | "positionals">,
): Projection | undefined {
  const command = parsed.positionals[0] ?? "";
  if (parsed.capability === "publication" && command === "pr") {
    return undefined;
  }

  return outputs[parsed.capability][command];
}
