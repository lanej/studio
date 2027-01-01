import { z } from "zod";
import { projectSchema } from "../execution/target.ts";
import { leadPlanSchema, planWorkersSchema, taskKey } from "../planning/plan.ts";
import { specRecord } from "../socrates/spec.ts";

export enum HandoffPhase {
  Pending = "pending",
  Complete = "complete",
  Uncertain = "uncertain",
}

export enum LocalTaskStatus {
  Pending = "pending",
  InProgress = "in_progress",
  Blocked = "blocked",
  Done = "done",
}

export const discoverySchema = z.object({
  id: z.uuid(),
  title: z.string().min(1),
  project: z.string(),
  conversation: z.string(),
  revision: z.string(),
  revises: z.object({ discovery: z.uuid(), root: z.string().min(1) }).optional(),
  openSpec: z
    .object({
      project: z.string(),
      change: z.string().optional(),
      approval: z.object({ digest: z.string(), at: z.string(), session: z.string() }).optional(),
    })
    .optional(),
  specification: specRecord.optional(),
  history: z.array(specRecord).default([]),
  leadPlan: leadPlanSchema,
  // Progress is local to the conversation's plan. It never changes the draft or its approval digest.
  localProgress: z.record(taskKey, z.enum(LocalTaskStatus)).optional(),
  planSpecificationRevision: z.string().optional(),
  handoff: z
    .object({
      operation: z.uuid(),
      digest: z.string(),
      revision: z.string(),
      phase: z.enum(HandoffPhase),
      workers: planWorkersSchema.optional(),
      supervision: z
        .object({
          session: z.string().min(1),
          dispatched: z.array(z.string()).default([]),
          received: z.array(z.string()).default([]),
          dispatch: z.object({ id: z.uuid(), retryAt: z.number() }).optional(),
        })
        .optional(),
      owner: z.object({ pid: z.number().int().positive(), started: z.string() }).optional(),
      target: projectSchema,
    })
    .optional(),
  approved: z.string().optional(),
  graph: z.record(z.string(), z.string()).optional(),
  acceptanceAmendments: z
    .array(
      z.object({
        id: z.uuid(),
        bead: z.string(),
        attempt: z.uuid().optional(),
        request: z.uuid(),
        reason: z.string().optional(),
        previous: z.string(),
        acceptance: z.string(),
      }),
    )
    .optional(),
});

export type Discovery = z.infer<typeof discoverySchema>;

export type DiscoveryHandoff = NonNullable<Discovery["handoff"]>;
