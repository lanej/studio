import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { selectorText } from "@lanej/pi-components";
import { Type } from "typebox";
import {
  approvalTextLimit,
  reviewUserApproval,
  type ApprovalDecision,
} from "../../decision/approval-panel.ts";

export const userApprovalTool = "user_approval";

const field = (description: string) =>
  Type.String({ minLength: 1, maxLength: approvalTextLimit, description });
const parameters = Type.Object({
  blockedReason: field(
    "State the actual blocker. Quote or accurately summarize any refusal. If only consent is missing, say so.",
  ),
  action: field(
    "Describe the exact action you propose, including its target, scope and expected effects.",
  ),
  rationale: field("Explain why this specific action is needed for the user's task."),
});

type ApprovalResult = ApprovalDecision | { decision: "cancelled" | "unavailable" };

function displayText(value: string): string {
  return selectorText(value)
    .replace(/\p{Bidi_Control}/gu, "")
    .trim();
}

function requestText(value: string): string {
  const text = displayText(value);
  if (visibleWidth(text.replace(/[\p{White_Space}\p{Default_Ignorable_Code_Point}]/gu, "")) === 0) {
    throw new Error("Each approval field needs visible text");
  }

  return text;
}

function resultText(result: ApprovalResult): string {
  switch (result.decision) {
    case "approved":
      return "Approved";
    case "denied":
      return result.notes === undefined ? "Denied" : `Denied with notes\n${result.notes}`;
    case "cancelled":
      return "Approval request cancelled";
    case "unavailable":
      return "Approval requires an interactive Studio session";
  }
}

export function registerUserApproval(pi: ExtensionAPI): void {
  pi.registerTool<typeof parameters, ApprovalResult>({
    name: userApprovalTool,
    label: "User Approval",
    description:
      "Ask the user for consent to one concrete proposed action before taking it. Use only when the user's decision can resolve the blocker. Approval applies to the described action only. The tool never runs that action or changes host permissions. On denial, cancellation, or unavailable UI, leave the action blocked. Submit the request before invoking the proposed action.",
    promptSnippet: "Ask for explicit operator approval of a specific blocked action.",
    executionMode: "sequential",
    parameters,
    renderCall(args, theme) {
      const title = theme.fg("toolTitle", theme.bold("User Approval"));
      const action = typeof args.action === "string" ? displayText(args.action) : "";
      return new Text(action.length === 0 ? title : `${title}\n${action}`, 0, 0);
    },
    renderResult(result, _options, theme, context) {
      const text = context.isError
        ? result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
        : resultText(result.details);
      const color = context.isError
        ? "error"
        : result.details.decision === "approved"
          ? "success"
          : "muted";
      return new Text(theme.fg(color, displayText(text)), 0, 0);
    },
    async execute(_id, params, signal, _update, ctx) {
      const details: ApprovalResult =
        !ctx.hasUI || ctx.mode !== "tui"
          ? { decision: "unavailable" }
          : ((await reviewUserApproval(
              ctx,
              {
                blockedReason: requestText(params.blockedReason),
                action: requestText(params.action),
                rationale: requestText(params.rationale),
              },
              signal,
            )) ?? { decision: "cancelled" });
      return { details, content: [{ type: "text", text: JSON.stringify(details) }] };
    },
  });
}
