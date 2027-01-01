import type { PRLifecycleValue, ReviewStateValue } from "./states.js";
import type { Lifecycle } from "./retirement.js";
import type { CheckWatch, CheckWatchState } from "./checks.js";

export type UnixMillis = number;

export enum TrackingHarness {
  Codex = "codex",
  Pi = "pi",
  Claude = "claude",
  OpenCode = "opencode",
  Gemini = "gemini",
  Copilot = "copilot",
  Cursor = "cursor",
}

const pullInboxHarnesses = new Set<string>(
  Object.values(TrackingHarness).filter((harness) => harness !== TrackingHarness.Codex),
);

export function usesNativePullInbox(harness: string): boolean {
  return pullInboxHarnesses.has(harness);
}

export function supportedTrackingTarget(target: AgentTarget): boolean {
  if (Object.is(target.harness, TrackingHarness.Codex)) {
    return true;
  }

  if (!usesNativePullInbox(target.harness) || target.endpoint !== "local") {
    return false;
  }

  return Object.is(target.harness, TrackingHarness.Pi)
    ? /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(target.sessionId)
    : /^[^\s\p{C}]{1,200}$/u.test(target.sessionId);
}

export interface AgentRef {
  id: string;
  harness: string;
  endpoint: string;
  sessionId: string;
  label?: string;
  lastObservedRuntime?: { version: string; observedAt: UnixMillis };
}

export interface AgentTarget {
  harness: string;
  endpoint: string;
  sessionId: string;
  label?: string;
}

export interface TrackedPR extends Lifecycle {
  id: string;
  url: string;
  originAgentId: string;
  ownerAgentId: string;
  enabled: boolean;
  createdAt: UnixMillis;
  updatedAt: UnixMillis;
  lastRefreshError?: { at: UnixMillis; message: string };
  observation?: PRObservation;
}

export type ObservationPart<T> =
  | { state: "complete"; value: T }
  | { state: "partial"; value: T; reason: string }
  | { state: "unavailable"; reason: string };

export interface CheckObservation {
  workflowRunId?: number;
  workflowRunAttempt?: number;
  suiteId?: number;
  workflowId?: number;
  runNumber?: number;
  event?: string;
  id: string;
  key: string;
  name: string;
  headSha: string;
  status: string;
  conclusion: string;
  at: number;
  durationMs?: number;
  errorOutput?: string;
  url: string;
}

export interface ReviewObservation {
  body?: string;
  id: string;
  author: string;
  headSha: string;
  state: ReviewStateValue;
  at: number;
  url: string;
}

export interface ReviewFeedback {
  source: "review" | "inline" | "conversation";
  id: string;
  revision: string;
  author: string;
  body: string;
  url: string;
  headSha?: string;
  path?: string;
  line?: number;
  reviewId?: string;
}

export interface TargetBase {
  ref: string;
  sha: string;
}

export interface PullRequestSource {
  author: string;
  repository: string;
}

export interface ActionEventContext {
  state: ActionState;
  prUrl: string;
  actorAgentId?: string;
  actorHarness?: string;
  actorSessionId?: string;
  actorLabel?: string;
}

export interface PRObservation {
  description?: string;
  title?: string;
  id: number;
  prId: string;
  observedAt: UnixMillis;
  headSha: string;
  baseSha: string;
  targetBase?: TargetBase;
  pullRequestSource?: PullRequestSource;
  lifecycle: PRLifecycleValue;
  mergeability: "mergeable" | "conflicting" | "unknown";
  checks: ObservationPart<CheckObservation[]>;
  reviews: ObservationPart<ReviewObservation[]>;
  feedback?: ObservationPart<ReviewFeedback[]>;
  workflows?: ObservationPart<CheckObservation[]>;
}

export type ObservationInput = Omit<PRObservation, "id" | "prId">;

export enum ActionState {
  Open = "open",
  Acknowledged = "acknowledged",
  Working = "working",
  Resolved = "resolved",
  Superseded = "superseded",
}

export type Blocker =
  | {
      kind: "check_results";
      watchId: string;
      headSha: string;
      state: CheckWatchState.Completed | CheckWatchState.Superseded;
      checks: CheckObservation[];
      replacementHeadSha?: string;
    }
  | { kind: "review_feedback"; feedback: ReviewFeedback }
  | { kind: "conflict"; headSha: string; baseSha: string; baseRef?: string }
  | {
      kind: "check_failed";
      sourceId: string;
      checkName: string;
      headSha: string;
      checkKey: string;
      check?: CheckObservation;
    }
  | {
      kind: "changes_requested";
      reviewId: string;
      reviewer: string;
      reviewedHeadSha: string;
    };

export interface ExecutionProfile {
  name: string;
  instructions: string;
  harness?: string;
  model?: string;
}

export type ActionProgress =
  | { state: ActionState.Open }
  | {
      state: ActionState.Acknowledged | ActionState.Working;
      at: number;
      agentId: string;
    }
  | {
      state: ActionState.Resolved;
      at: number;
      observationId: number;
      reason: string;
    }
  | { state: ActionState.Superseded; at: number; reason: string };

export interface Action {
  id: string;
  prId: string;
  openedObservationId: number;
  sourceKey: string;
  ownerAgentId: string;
  blocker: Blocker;
  summary: string;
  evidenceUrl: string;
  profile: ExecutionProfile;
  progress: ActionProgress;
  createdAt: number;
  updatedAt: number;
}

export enum DeliveryState {
  Pending = "pending",
  Sending = "sending",
  Delivered = "delivered",
  Uncertain = "uncertain",
  Unavailable = "unavailable",
  Cancelled = "cancelled",
}

export type DeliveryProgress =
  | { state: DeliveryState.Pending; nextAttemptAt: number }
  | { state: DeliveryState.Sending; startedAt: number }
  | {
      state: DeliveryState.Delivered;
      at: number;
      turnId?: string;
      queueId?: string;
      note?: string;
    }
  | {
      state: DeliveryState.Uncertain | DeliveryState.Unavailable | DeliveryState.Cancelled;
      at: number;
      reason: string;
    };

export interface Delivery {
  retryCount?: number;
  id: string;
  actionId: string;
  recipientAgentId: string;
  progress: DeliveryProgress;
  createdAt: number;
  updatedAt: number;
}

export interface DeliveryAttempt {
  deliveryId: string;
  number: number;
  startedAt: number;
  harnessVersion?: string;
  outcome:
    | { state: "sending" }
    | { state: "accepted"; at: number; turnId?: string; queueId?: string }
    | { state: "rejected" | "uncertain"; at: number; reason: string };
}

export interface TrackingSnapshot {
  prs: TrackedPR[];
  agents: AgentRef[];
  actions: Action[];
  deliveries: Delivery[];
  attempts: DeliveryAttempt[];
  checkWatches: CheckWatch[];
}

export const unfinished = (a: Action): boolean =>
  [ActionState.Open, ActionState.Acknowledged, ActionState.Working].includes(a.progress.state);
