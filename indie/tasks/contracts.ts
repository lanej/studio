import { z } from "zod";

export enum TaskStatus {
  Open = "open",
  InProgress = "in_progress",
  Blocked = "blocked",
  Deferred = "deferred",
  Closed = "closed",
}

export enum TaskRelationship {
  ParentChild = "parent-child",
  Blocks = "blocks",
}

export function knownTaskStatus(value: string): TaskStatus | undefined {
  const parsed = z.enum(TaskStatus).safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function knownRelationship(value: string): TaskRelationship | undefined {
  const parsed = z.enum(TaskRelationship).safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

const dependency = z.union([
  z
    .object({
      id: z.string(),
      dependency_type: z.string(),
    })
    .loose(),
  z
    .object({ depends_on_id: z.string(), type: z.string() })
    .loose()
    .transform((edge) => ({
      ...edge,
      id: edge.depends_on_id,
      dependency_type: edge.type,
    })),
]);
export const taskSchema = z
  .object({
    id: z.string().min(1),
    title: z.string(),
    status: z.string(),
    assignee: z.string().optional(),
    description: z.string().optional(),
    acceptance_criteria: z.string().optional(),
    parent: z.string().optional(),
    parent_id: z.string().optional(),
    dependencies: z.array(dependency).optional(),
  })
  .loose();

export type Task = z.infer<typeof taskSchema>;

export interface TaskReview {
  finding: string | undefined;
}

export function parentId(task: Task): string | undefined {
  return (
    task.parent ??
    task.parent_id ??
    task.dependencies?.find(
      (edge) => knownRelationship(edge.dependency_type) === TaskRelationship.ParentChild,
    )?.id
  );
}
