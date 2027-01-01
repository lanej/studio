import { isAbsolute } from "node:path";
import { z } from "zod";
import { idleStatusSchema } from "../sessions/idle-status.ts";
import { AgentRole } from "../config.ts";

export const delegateTool = "spawn_agent";
export const resumeTool = "resume_agent";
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

export const nameSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/u)
  .refine((name) => name.toLowerCase() !== "stop", "Choose a name other than stop");

export const recordSchema = z.object({
  id: z.uuid(),
  parent: z.string(),
  name: nameSchema.optional(),
  assignment: z.string().max(8000).optional(),
  origin: z.string().optional(),
  updatedAt: z.number().optional(),
  contextPercent: z.number().optional(),
  omittedReads: z.array(z.string()).optional(),
  cache: z.object({ timestamp: z.number(), ttlMs: z.number() }).optional(),
  idle: idleStatusSchema.optional(),
  lastIdleAttempt: z.string().optional(),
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
