import { isAbsolute } from "node:path";
import { z } from "zod";
import { AgentRole } from "../config.ts";

export const delegateTool = "studio_delegate";
const roles = [AgentRole.Explorer, AgentRole.Reviewer] as const;
export const roleSchema = z.enum(roles);
export const allocation = z.object({
  id: z.string().regex(/^[a-f0-9]{32}$/),
  path: z.string().refine(isAbsolute),
  branch: z.string().min(1),
  agent: z.literal("pi"),
  owner_id: z.string(),
  state: z.literal("active"),
});
export enum State {
  Allocating = "allocating",
  Ready = "ready",
  Launching = "launching",
  Complete = "complete",
  Failed = "failed",
  Cancelled = "cancelled",
  Uncertain = "uncertain",
}
export const recordSchema = z.object({
  id: z.uuid(),
  parent: z.string(),
  role: roleSchema,
  purpose: z.literal("research").optional(),
  discovery: z.uuid().optional(),
  source: z.string(),
  repository: z.string(),
  model: z.string(),
  reasoning: z.string(),
  state: z.enum(State),
  allocationAuthority: z
    .object({
      executable: z.string().refine(isAbsolute),
      stateDirectory: z.string().refine(isAbsolute),
    })
    .optional(),
  allocationExited: z.boolean().optional(),
  worktree: allocation.optional(),
  session: z.string().optional(),
  sessionFile: z.string().optional(),
});
export type Attempt = z.infer<typeof recordSchema>;

export const textResult = (text: string) => ({
  content: [{ type: "text" as const, text }],
  details: undefined,
});

export const commit = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
