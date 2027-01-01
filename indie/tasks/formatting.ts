import { z } from "zod";
import { selection, taskAssignmentSchema } from "../config.ts";
import { describeWorkerAssignment } from "../planning/plan.ts";
import {
  knownRelationship,
  parentId,
  TaskRelationship,
  type Task,
  type TaskReview,
} from "./contracts.ts";
import type { TreeRow } from "./tree.ts";

function inlineText(value: string): string {
  return value.replace(/\p{Cc}/gu, " ");
}

export function taskReviewLabel(review: TaskReview): string {
  return review.finding === undefined ? "Reviewing" : "Changes requested";
}

export function taskLabel(row: TreeRow): string {
  const indent = "  ".repeat(Math.min(row.depth, 12));
  const omitted = row.depth > 12 ? "… " : "";

  return inlineText(
    `${indent}${omitted}${row.task.id} · ${row.task.title}  ${row.task.status}${row.warning === undefined ? "" : " ⚠"}`,
  );
}

const workerMetadata = z.object({
  "studio.task": z.object({ assignment: taskAssignmentSchema }),
  "studio.worker": selection,
});

export function taskWorkerAssignment(task: Task) {
  const metadata = workerMetadata.safeParse(task["metadata"]).data;
  if (!metadata) {
    return undefined;
  }

  const { assignment } = metadata["studio.task"];
  const worker = metadata["studio.worker"];
  if (assignment.reasoning !== worker.reasoning) {
    return undefined;
  }

  return { assignment, worker };
}

export function taskWorkerDetails(task: Task): string | undefined {
  const observed = taskWorkerAssignment(task);

  return !observed
    ? undefined
    : `Worker · ${describeWorkerAssignment(observed.assignment)}\nModel · ${observed.worker.provider}/${observed.worker.model}`;
}

export function taskDetails(
  task: Task,
  workspace: string,
  renderStatus: (status: string) => string = (status) => status,
  review?: TaskReview,
): string {
  const blockers =
    task.dependencies
      ?.filter((edge) => knownRelationship(edge.dependency_type) === TaskRelationship.Blocks)
      .map((edge) => edge.id) ?? [];
  const parent = parentId(task);
  const lines = [
    `${workspace} / ${task.id} · ${task.title}`,
    `Status: ${task.status}`,
    review?.finding,
    parent !== undefined ? `Parent: ${parent}` : undefined,
    blockers.length > 0 ? `Blocked by: ${blockers.join(", ")}` : undefined,
    taskWorkerDetails(task),
    "",
    task.description,
    task.acceptance_criteria !== undefined
      ? `\nAcceptance criteria:\n${task.acceptance_criteria}`
      : undefined,
  ]
    .filter((line) => line !== undefined)
    .map((line) => line.replace(/(?!\n)\p{Cc}/gu, ""));
  lines[1] = `Status: ${renderStatus(inlineText(task.status))}`;
  if (review) {
    lines[1] += ` · ${taskReviewLabel(review)}`;
  }

  return lines.join("\n");
}
