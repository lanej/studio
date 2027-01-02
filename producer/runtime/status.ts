import type { Attendance } from "@lanej/indie/execution/observation.ts";

export {
  formatRuntimeSummary,
  readRuntimeStatus,
  runtimeStatusOverSocket,
  runtimeAttemptGroups,
  runtimeStatusSchema,
  statusLine,
  supervisorLabel,
  supervisorStatus,
  type RuntimeStatus,
} from "@lanej/indie/execution/status.ts";

export function attendanceStatus(attendance: Attendance | undefined): string {
  return attendance === "attended" ? "● Attended" : "○ Unattended";
}
