import { fields, rows } from "../cli/projection.js";
import { trackingGuidance } from "../tracking/guidance.js";

const receipt = fields(["id", "state", "url", "error", "tracking", "legacy", "detail"]);

function singleReceipt(value: unknown): Record<string, unknown> {
  const result = receipt(value);
  switch (result["tracking"]) {
    case "active":
      return { ...result, guidance: trackingGuidance };
    case "pending":
      return {
        ...result,
        guidance: `Confirm tracking with publisher publication show ${String(result["id"])}. Once active, Publisher will notify the owner of actionable results. Do not poll for PR events separately.`,
      };
    default:
      return result;
  }
}

export const publicationOutputs = {
  "submit-pr": singleReceipt,
  submission: singleReceipt,
  "retry-submission": singleReceipt,
  submissions: fields(["next"], { items: rows(receipt) }),
};
