import { z } from "zod";

export const verificationSchema = z.object({
  summary: z.string(),
  check: z.array(z.string()),
  exitCode: z.number().int().nullable(),
  gitHead: z.string(),
  gitState: z.string(),
  output: z.string(),
  reason: z.string().optional(),
});

export type Verification = z.infer<typeof verificationSchema>;
