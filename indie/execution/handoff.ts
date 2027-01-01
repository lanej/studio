import { guidanceBinding, type GuidanceBinding } from "./guidance.ts";
import { assertVerificationIsolation } from "./sandbox.ts";
import { isDeepStrictEqual } from "node:util";
import { create, fromJson, toBinary } from "@bufbuild/protobuf";
import { realpathSync } from "node:fs";
import { z } from "zod";
import { loadConfig, requireProfile, workerForTask, type StudioConfig } from "../config.ts";
import { planDigest, TaskDelivery, type LeadDraft, type PlanWorkers } from "../planning/plan.ts";
import { requireIntegration } from "../integrations/availability.ts";
import { publisher } from "../integrations/publisher-cli.ts";
import { requireProducer, startProducer } from "../integrations/producer.ts";
import { HandoffPhase, type Discovery } from "../discovery/model.ts";
import { Discoveries } from "../discovery/store.ts";
import { SpecStatus } from "../socrates/spec.ts";
import { ExecutionStore } from "./store.ts";
import { projectSchema, type InteractiveTarget, type RuntimeProject } from "./target.ts";
import { processMatchesStart, processStart } from "../process.ts";
import { assertRuntimeProfile, profileDigest } from "./profile.ts";
import { verifyInteractiveTarget } from "./interactive-target.ts";
import { setTimeout as delay } from "node:timers/promises";
import {
  FrozenSpecificationSchema,
  SubmissionState,
  SubmitApprovedTaskGraphRequestSchema,
  SubmitTaskGraphRequestSchema,
} from "../generated/producer/execution_pb.ts";
import {
  producerExecutionClient,
  producerJsonObject,
  producerRequestLimitBytes,
  projectFingerprint,
} from "../integrations/producer-api.ts";

export function handoffWorkers(
  config: StudioConfig,
  draft: LeadDraft | null,
): PlanWorkers | undefined {
  const assigned = draft?.tasks.filter((task) => task.assignment !== undefined) ?? [];
  if (assigned.length === 0) {
    return undefined;
  }

  const roles = requireProfile(config);

  return Object.fromEntries(
    assigned.map((task) => [task.key, workerForTask(roles, task.assignment)]),
  );
}

export function retainedInteractiveTarget(record: Discovery): InteractiveTarget | undefined {
  if (record.handoff === undefined) {
    return undefined;
  }

  const store = new ExecutionStore();
  try {
    return store.intent(record.revision)?.interactive;
  } finally {
    store.close();
  }
}

export type HandoffPlacement =
  | { kind: "retained"; target: InteractiveTarget }
  | { kind: "zellij" }
  | { kind: "headless" };

export class HandoffPlacementChanged extends Error {
  constructor() {
    super("Worker placement changed. Review the updated placement before approving.");
  }
}

export function handoffPlacement(config: StudioConfig, record: Discovery): HandoffPlacement {
  const target = retainedInteractiveTarget(record);
  if (target) {
    return { kind: "retained", target };
  }

  return { kind: config.integrations.zellij.enabled ? "zellij" : "headless" };
}

export function handoffTarget(config: StudioConfig, record: Discovery): RuntimeProject {
  if (!config.runtime.enabled) {
    throw new Error(
      "Enable runtime and configure this project before approving unattended execution",
    );
  }

  if (!config.integrations.worktrees.enabled) {
    throw new Error("Enable the native worktree integration for execution");
  }

  const project = config.runtime.projects.find(
    (item) => realpathSync(item.root) === record.project,
  );
  if (!project) {
    throw new Error("Configure this project's runtime repository and Beads service");
  }

  requireProfile(config);
  if (project.source.reviewOnly === true) {
    throw new Error(
      "Review-only Beads authority does not permit unattended task creation or completion",
    );
  }

  return projectSchema.parse({
    ...project,
    root: record.project,
    id: project.source.projectId,
    profileDigest: profileDigest(config),
  });
}

async function verifyHandoff(
  record: Discovery,
  config: StudioConfig,
  enrolled: RuntimeProject,
  workers?: PlanWorkers,
): Promise<void> {
  await requireIntegration(config, "worktrees");
  if (
    record.leadPlan.draft?.tasks.some((task) => task.delivery === TaskDelivery.PullRequest) === true
  ) {
    await requireIntegration(config, "publisher");
    await publisher(enrolled.root, "pr", "instructions");
  }

  const enrollment = new ExecutionStore();
  try {
    enrollment.validateEnrollment(enrolled);
  } finally {
    enrollment.close();
  }
  await assertRuntimeProfile(config, workers);
  await assertVerificationIsolation(enrolled.root, enrolled.verificationReadPaths);
}

export async function previewProjectGuidance(
  project: RuntimeProject,
  revision: string,
  draft: LeadDraft,
) {
  if (!project.guidance) {
    return;
  }

  const response = await producerExecutionClient().previewGuidance({
    projectId: project.id,
    revision,
    draftDigest: planDigest(draft),
    scopes: draft.tasks.map(({ key, owns }) => ({ key, owns })),
  });
  return { binding: guidanceBinding.parse(response.binding), summary: response.summary };
}

export async function approveHandoff(
  record: Discovery,
  target: RuntimeProject,
  placement: HandoffPlacement,
  workers?: PlanWorkers,
  specificationApprovalAt?: string,
  supervisionSession?: string,
  guidance?: GuidanceBinding,
): Promise<void> {
  const producer = await requireProducer();
  const client = producerExecutionClient();
  const status = await client.getStatus({ includeDashboard: false });
  const interactive = placement.kind === "retained" ? placement.target : undefined;
  if (target.guidance && (!status.pinnedGuidance || !guidance)) {
    throw new Error("Review pinned guidance using a compatible Producer before approval");
  }

  const discoveries = new Discoveries();
  let locked: Discovery;
  try {
    const prior = record.handoff;
    let recover = false;
    if (prior?.phase === HandoffPhase.Pending) {
      if (!prior.owner || (await processMatchesStart(prior.owner.pid, prior.owner.started))) {
        throw new Error(
          "The handoff owner is live or lacks a settled identity; retain the pending effect before retrying",
        );
      }

      recover = true;
    }

    locked = discoveries.beginHandoff(
      record,
      target,
      { pid: process.pid, started: await processStart(process.pid) },
      recover,
      workers,
      specificationApprovalAt,
      supervisionSession,
    );
  } catch (error) {
    discoveries.close();
    throw error;
  }
  const operation = z.uuid().parse(locked.handoff?.operation);
  let submitted = false;
  let project: RuntimeProject;
  try {
    const config = await loadConfig();
    if (!isDeepStrictEqual(handoffPlacement(config, locked), placement)) {
      throw new HandoffPlacementChanged();
    }

    project = handoffTarget(config, locked);
    if (
      !isDeepStrictEqual(project, target) ||
      !isDeepStrictEqual(handoffWorkers(config, locked.leadPlan.draft), workers)
    ) {
      throw new Error(
        "Runtime project authority or the global profile changed after the displayed approval",
      );
    }

    await verifyHandoff(locked, config, project, workers);
    if (interactive) {
      await ensureInteractiveSupervisor(producer);
      await verifyInteractiveTarget(interactive);
    }
  } catch (error) {
    discoveries.change(
      record.id,
      (row) => {
        if (row.handoff?.operation === operation) {
          row.handoff = record.handoff;
          row.specification = record.specification;
        }
      },
      true,
    );
    discoveries.close();
    throw error;
  }
  const draft = record.leadPlan.draft;
  if (draft === null) {
    throw new Error("No breakdown to approve");
  }

  const digest = planDigest(draft);
  try {
    if (guidance !== undefined) {
      const refreshed = await previewProjectGuidance(project, record.revision, draft);
      if (!isDeepStrictEqual(guidance, refreshed?.binding)) {
        throw new Error(
          `Guidance changed after preview (${guidance.commit.slice(0, 12)} → ${refreshed?.binding.commit.slice(0, 12) ?? "disabled"}). Review the plan again.`,
        );
      }
    }

    const specification = locked.specification;
    const frozenSpecification =
      specification?.status === SpecStatus.Frozen &&
      specification.approvalAt !== undefined &&
      specification.draft !== null &&
      specification.exchange === undefined &&
      specification.pendingReview === undefined
        ? fromJson(
            FrozenSpecificationSchema,
            producerJsonObject.parse(
              JSON.parse(
                JSON.stringify({
                  version: specification.version,
                  acceptedRevision: specification.acceptedRevision,
                  approvalAt: specification.approvalAt,
                  draft: specification.draft,
                  authoringContract: specification.authoringContract,
                  coverageRevision: specification.coverageRevision,
                }),
              ),
            ),
          )
        : undefined;
    const useTyped = frozenSpecification !== undefined && status.typedPayloads;
    const request = create(SubmitTaskGraphRequestSchema, {
      requestId: record.revision,
      projectId: project.id,
      title: record.title,
      summary: draft.summary,
      tasks: draft.tasks.map((task) => ({
        ...task,
        check: task.check ?? [],
        checkConfigured: task.check !== undefined,
      })),
      pullRequestMerge: draft.pullRequestMerge,
      handoff: {
        revision: record.revision,
        digest,
        projectFingerprint: projectFingerprint(project),
        guidance,
        revisesRoot: locked.revises?.root,
        interactive,
        frozenSpecification: useTyped ? frozenSpecification : undefined,
        specification:
          useTyped || specification === undefined
            ? undefined
            : producerJsonObject.parse(JSON.parse(JSON.stringify(specification))),
      },
    });
    const approved = useTyped
      ? create(SubmitApprovedTaskGraphRequestSchema, { graph: request })
      : undefined;
    const requestSize =
      approved === undefined
        ? toBinary(SubmitTaskGraphRequestSchema, request).byteLength
        : toBinary(SubmitApprovedTaskGraphRequestSchema, approved).byteLength;
    if (requestSize > producerRequestLimitBytes) {
      throw new Error(
        "The plan and specification exceed Producer’s 1 MiB request limit. Shorten them and review again.",
      );
    }

    submitted = true;
    const { submission } = await (approved === undefined
      ? client.submitTaskGraph(request)
      : client.submitApprovedTaskGraph(approved));
    if (submission?.state === SubmissionState.FAILED) {
      submitted = false;
    }

    if (submission?.state !== SubmissionState.ENQUEUED) {
      throw new Error(submission?.detail ?? "Producer did not confirm that the graph was queued");
    }

    const ids = submission.taskIds;
    discoveries.change(
      record.id,
      (row) => {
        if (
          row.handoff?.operation !== operation ||
          row.handoff.revision !== record.revision ||
          row.handoff.digest !== digest
        ) {
          throw new Error("The handoff identity changed; retain its receipt before reconciliation");
        }

        row.approved = digest;
        row.graph = ids;
        row.handoff.phase = HandoffPhase.Complete;
      },
      true,
    );
  } catch (error) {
    discoveries.change(
      record.id,
      (row) => {
        if (row.handoff?.operation === operation) {
          if (submitted) {
            row.handoff.phase = HandoffPhase.Uncertain;
          } else {
            row.handoff = record.handoff;
            row.specification = record.specification;
          }
        }
      },
      true,
    );
    throw error;
  } finally {
    discoveries.close();
  }
  try {
    await startProducer(producer);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Approved work is queued in Beads. Producer start was not confirmed. ${detail}`,
      { cause: error },
    );
  }
}

async function ensureInteractiveSupervisor(producer: string): Promise<void> {
  await startProducer(producer);
  const store = new ExecutionStore();
  try {
    const deadline = Date.now() + 5000;
    do {
      const supervisor = store.supervisor();
      if (supervisor && (await processMatchesStart(supervisor.pid, supervisor.started))) {
        if (supervisor.interactiveDispatch !== true || supervisor.stop) {
          throw new Error(
            "Restart the Studio runtime on this version before approving interactive execution",
          );
        }

        return;
      }

      await delay(100);
    } while (Date.now() < deadline);
    throw new Error("Studio did not confirm an interactive-capable runtime");
  } finally {
    store.close();
  }
}
