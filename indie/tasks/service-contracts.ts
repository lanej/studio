import { z } from "zod";

export const beadSchema = z.looseObject({
  id: z.string().min(1),
  title: z.string(),
  description: z.string().default(""),
  acceptance_criteria: z.string().default(""),
  status: z.string(),
  assignee: z.string().default(""),
  revision: z.string().min(1),
  metadata: z.record(z.string(), z.unknown()).default({}),
});

export type NativeBead = z.infer<typeof beadSchema>;

export const owner = (attempt: string): string => `pi:${attempt}`;

export class ClaimRefused extends Error {}

export class BeadChanged extends Error {}

export function sameBrief(left: NativeBead, right: NativeBead): boolean {
  return (
    left.id === right.id &&
    left.title === right.title &&
    left.description === right.description &&
    left.acceptance_criteria === right.acceptance_criteria
  );
}
