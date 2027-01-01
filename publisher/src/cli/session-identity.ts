import { TrackingHarness } from "../tracking/types.js";
import type { Options } from "./contracts.js";

const sessionVariables: ReadonlyArray<readonly [TrackingHarness, string]> = [
  [TrackingHarness.Codex, "CODEX_THREAD_ID"],
  [TrackingHarness.Pi, "PI_SESSION_ID"],
  [TrackingHarness.Claude, "CLAUDE_CODE_SESSION_ID"],
  [TrackingHarness.OpenCode, "OPENCODE_SESSION_ID"],
  [TrackingHarness.Gemini, "GEMINI_SESSION_ID"],
  [TrackingHarness.Copilot, "COPILOT_SESSION_ID"],
];

export function sessionTarget(values: Options, registered = true) {
  const thread = values["thread-id"]?.trim();
  if (thread === "") {
    throw new Error("--thread-id requires a nonblank session ID.");
  }

  const candidates = sessionVariables.flatMap(([harness, variable]) => {
    if (values.harness !== undefined && !Object.is(values.harness, harness)) {
      return [];
    }

    const sessionId = process.env[variable]?.trim() ?? "";
    return sessionId === "" ? [] : [{ harness, variable, sessionId }];
  });
  if (thread === undefined && candidates.length > 1) {
    const variables = candidates.map(({ variable }) => variable).join(", ");
    throw new Error(
      `Multiple agent session variables are set (${variables}). Pass --harness or --agent-id where supported.`,
    );
  }

  const candidate = candidates[0];
  const sessionId = thread ?? candidate?.sessionId;
  if (sessionId === undefined) {
    throw new Error(
      "No agent session ID found. Run from a supported agent session or pass --harness and --thread-id." +
        (registered ? " You can also pass --agent-id or set PUBLISHER_AGENT_ID." : ""),
    );
  }

  return {
    harness:
      values.harness ??
      (thread === undefined ? candidate?.harness : undefined) ??
      TrackingHarness.Codex,
    sessionId,
    endpoint:
      values.endpoint ??
      (process.env["PUBLISHER_ENDPOINT"] ?? process.env["OCTO_MANAGER_ENDPOINT"])?.trim() ??
      "",
  };
}
