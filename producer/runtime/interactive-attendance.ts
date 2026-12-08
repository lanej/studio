import type { ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { Attendance } from "@lanej/studio/execution/observation.ts";
import { assignmentInputExtension } from "@lanej/studio/worker/extensions/assignment-input.ts";

export function retainedAssignmentInput(
  check: () => Promise<void>,
  attendance: () => Attendance | undefined,
): ExtensionFactory {
  const requireAttended = () => {
    if (attendance() !== "attended")
      throw new Error("Switch the worker to Attended in Producer before sending guidance");
  };
  const admit = assignmentInputExtension(async () => {
    requireAttended();
    await check();
    requireAttended();
  });
  return (pi) => {
    const showAttendance = (_event: unknown, ctx: ExtensionContext) => {
      ctx.ui.setStatus("producer-attendance", attendance() === "attended" ? "Attended" : "Unattended");
    };
    pi.on("session_start", showAttendance);
    pi.on("before_provider_request", showAttendance);
    return admit(pi);
  };
}
