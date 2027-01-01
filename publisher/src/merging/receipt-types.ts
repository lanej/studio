import { Type, type Static } from "typebox";
import type { NextStep } from "../repository/contracts.js";

export type RepositoryNextStep = (
  prId: string,
  agentId: string,
  state: NextStep,
) => string | undefined;

import { Method, Sha } from "./contracts.js";

export const ReceiptTargetSchema = Type.Object(
  {
    prId: Type.String({ minLength: 1 }),
    actionId: Type.String({ minLength: 1 }),
    ownerId: Type.String({ minLength: 1 }),
    epoch: Type.Integer(),
    head: Sha,
    context: Type.String({ minLength: 1 }),
    policy: Type.String(),
    method: Method,
  },
  { additionalProperties: false },
);

export type ReceiptTarget = Static<typeof ReceiptTargetSchema>;

const CheckBlockerSchema = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 300 }),
    status: Type.Union([Type.Literal("failed"), Type.Literal("missing")]),
  },
  { additionalProperties: false },
);

export type CheckBlocker = Static<typeof CheckBlockerSchema>;

export const NoticeReadinessSchema = Type.Object(
  {
    target: ReceiptTargetSchema,
    policy: Type.String(),
    checkedAt: Type.Integer(),
    generation: Type.Integer({ minimum: 1 }),
    recipients: Type.Array(Type.String()),
    retryAt: Type.Integer(),
    eligible: Type.Boolean(),
    reason: Type.String({ maxLength: 1000 }),
    checkBlocker: Type.Optional(CheckBlockerSchema),
    inspectionError: Type.Optional(Type.String({ maxLength: 1000 })),
  },
  { additionalProperties: false },
);

export type NoticeReadiness = Static<typeof NoticeReadinessSchema>;

export interface MessagePresentation {
  status?: "ready" | "review_unavailable" | "blocked" | "feedback_assessment";
  head?: string;
  defer?: boolean;
  checkedAt?: number;
  instructions?: string;
  summary?: string;
  nextStep?: string;
  nextAction?: string;
  mergeTarget?: ReceiptTarget;
}
