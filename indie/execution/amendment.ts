import { Code, ConnectError } from "@connectrpc/connect";
import { toJson } from "@bufbuild/protobuf";
import { isDeepStrictEqual } from "node:util";
import { BeadsError } from "@lanej/task-runtime/beads";
import { z } from "zod";
import { knownTaskStatus, TaskStatus } from "../tasks/contracts.ts";
import { TaskBeads } from "../tasks/service.ts";
import { beadSchema, type NativeBead } from "../tasks/service-contracts.ts";
import { draftSchema } from "../planning/plan.ts";
import { type Discovery, HandoffPhase } from "../discovery/model.ts";
import { Discoveries } from "../discovery/store.ts";
import { randomUUID } from "node:crypto";
import { acceptanceAmendmentKey } from "./status-beads.ts";
import {
  ExecutionPhase,
  operatorDecisionSchema,
  pendingDecision,
  type OperatorDecision,
} from "./store.ts";
import { TaskDecisionAttemptSchema } from "../generated/producer/execution_pb.ts";
import {
  inspectProducerTask,
  producerExecutionClient,
  producerJsonObject,
  taskRecordBodyFromProto,
} from "../integrations/producer-api.ts";

const markerSchema = z.object({
  attempt: z.uuid().optional(),
  request: z.uuid(),
  reason: z.string().optional(),
  previous: z.string(),
  state: z.enum(["held", "applied", "released"]),
  approval: z.uuid().optional(),
});

type Marker = z.infer<typeof markerSchema>;

type AmendmentApproval = NonNullable<Discovery["acceptanceAmendments"]>[number];

export const amendedAcceptance = z.string().trim().min(1).max(8000);
const clarificationKey = "studio.leadClarifications";
const clarificationSchema = z.array(
  z.object({
    text: amendedAcceptance,
    evidence: z.string().trim().min(1).max(2000),
  }),
);

export function leadClarifications(bead: Pick<NativeBead, "metadata">) {
  return clarificationSchema.optional().parse(bead.metadata[clarificationKey]) ?? [];
}

export function acceptanceAmendment(bead: NativeBead): Marker | undefined {
  return markerSchema.optional().parse(bead.metadata[acceptanceAmendmentKey]);
}

export function matchesAmendmentApproval(bead: NativeBead, approval: AmendmentApproval): boolean {
  const marker = acceptanceAmendment(bead);

  return (
    marker?.state === "applied" &&
    marker.approval === approval.id &&
    approval.bead === bead.id &&
    approval.attempt === marker.attempt &&
    approval.request === marker.request &&
    approval.reason === marker.reason &&
    approval.previous === marker.previous &&
    approval.acceptance === bead.acceptance_criteria
  );
}

function approvedTask(bead: NativeBead, accepted = bead.acceptance_criteria) {
  const task = draftSchema.shape.tasks.element.parse(bead.metadata["studio.task"]);
  if (
    task.title !== bead.title ||
    task.description !== bead.description ||
    task.acceptance !== accepted
  ) {
    throw new Error(
      "The bead brief differs from its recorded Studio task. Reconcile it before amending.",
    );
  }

  return task;
}

export class AmendmentBeads extends TaskBeads {
  constructor(source: ConstructorParameters<typeof TaskBeads>[0]) {
    if (source.reviewOnly === true) {
      throw new Error("This Beads authority is review-only");
    }

    super(source);
  }

  async hold(
    before: NativeBead,
    source: { attempt: string; request: string },
  ): Promise<NativeBead> {
    approvedTask(before);
    const existing = acceptanceAmendment(before);
    if (
      existing?.state === "applied" ||
      existing?.state === "held" ||
      existing?.request === source.request
    ) {
      throw new Error(
        "This bead already has a held or completed amendment for the selected evidence",
      );
    }

    if (knownTaskStatus(before.status) !== TaskStatus.Open || before.assignee !== "") {
      throw new Error("Only an open, unclaimed bead can be held for amendment");
    }

    return this.patch(before, TaskStatus.Deferred, {
      [acceptanceAmendmentKey]: {
        ...source,
        previous: before.acceptance_criteria,
        state: "held",
      } satisfies Marker,
    });
  }

  async clarify(
    before: NativeBead,
    clarification: z.infer<typeof clarificationSchema>[number],
  ): Promise<NativeBead> {
    const saved = leadClarifications(before);
    if (saved.some(({ text }) => text === clarification.text)) {
      return before;
    }

    return await this.patch(before, TaskStatus.Open, {
      [clarificationKey]: [...saved, clarification],
    });
  }

  async correct(before: NativeBead, approval: AmendmentApproval): Promise<NativeBead> {
    if (
      knownTaskStatus(before.status) !== TaskStatus.Open ||
      before.assignee !== "" ||
      acceptanceAmendment(before)?.state === "held" ||
      approval.bead !== before.id ||
      approval.attempt !== undefined ||
      approval.reason === undefined
    ) {
      throw new Error("Only an open, unclaimed bead without a hold can receive a lead correction");
    }

    return await this.patch(
      before,
      TaskStatus.Open,
      {
        [acceptanceAmendmentKey]: {
          request: approval.request,
          reason: approval.reason,
          previous: approval.previous,
          approval: approval.id,
          state: "applied",
        } satisfies Marker,
      },
      amendedAcceptance.parse(approval.acceptance),
    );
  }

  async release(before: NativeBead, approval: AmendmentApproval | undefined): Promise<NativeBead> {
    const saved = acceptanceAmendment(before);
    approvedTask(before);
    if (
      saved?.state !== "held" ||
      knownTaskStatus(before.status) !== TaskStatus.Deferred ||
      before.assignee !== "" ||
      before.acceptance_criteria !== saved.previous
    ) {
      throw new Error(
        "The held amendment or its original acceptance criteria changed. Inspect the current bead.",
      );
    }

    if (
      approval !== undefined &&
      (approval.bead !== before.id ||
        approval.attempt !== saved.attempt ||
        approval.request !== saved.request ||
        approval.previous !== saved.previous)
    ) {
      throw new Error("The amendment approval does not match this held bead");
    }

    const proposed =
      approval === undefined ? undefined : amendedAcceptance.parse(approval.acceptance);

    return this.patch(
      before,
      TaskStatus.Open,
      {
        [acceptanceAmendmentKey]: (approval === undefined
          ? { ...saved, state: "released" }
          : { ...saved, state: "applied", approval: approval.id }) satisfies Marker,
      },
      proposed,
    );
  }

  private async patch(
    before: NativeBead,
    status: TaskStatus,
    metadata: Record<string, unknown>,
    acceptance?: string,
  ) {
    await this.verifyAuthority();
    try {
      const receipt = await this.result(
        this.client.PATCH("/v0/beads/issues/{id}", {
          params: { path: { id: before.id } },
          body: {
            actor: "studio-amendment",
            expected_version: before.revision,
            expected_status: before.status,
            expected_assignee: "",
            force_close_policy: false,
            force_assignee_transfer: false,
            patch: {
              status,
              ...(acceptance === undefined ? {} : { acceptance_criteria: acceptance }),
              metadata: { merge: metadata },
            },
          },
        }),
      );
      const updated = beadSchema.parse({ ...receipt.issue, revision: receipt.revision });
      if (
        updated.id === before.id &&
        knownTaskStatus(updated.status) === status &&
        Object.entries(metadata).every(([key, value]) =>
          isDeepStrictEqual(updated.metadata[key], value),
        ) &&
        updated.acceptance_criteria === (acceptance ?? before.acceptance_criteria)
      ) {
        return updated;
      }
    } catch (cause) {
      if (cause instanceof BeadsError && cause.status === 409) {
        throw new Error("The bead changed or a worker claimed it first. Review the current bead.", {
          cause,
        });
      }

      if (cause instanceof BeadsError && cause.status < 500) {
        throw cause;
      }

      throw new Error(
        "Beads did not confirm the amendment. Reopen it to check its recorded state.",
        { cause },
      );
    }
    throw new Error(
      "Beads returned an unexpected amendment receipt. Reopen it to check its recorded state.",
    );
  }
}

function amendmentGraph(record: Discovery) {
  const { handoff, graph, approved } = record;
  if (approved === undefined || handoff?.phase !== HandoffPhase.Complete || graph === undefined) {
    throw new Error("Select a completed Morris handoff before amending a bead");
  }

  return { handoff, graph, approved, tasks: record.leadPlan.draft?.tasks ?? [] };
}

async function inspectAmendmentTask(
  source: ConstructorParameters<typeof TaskBeads>[0],
  id: string,
) {
  const task = await inspectProducerTask(source, id);
  return { ...task, target: { project: source.projectId, id }, source };
}

function belongsToHandoff(
  target: Awaited<ReturnType<typeof inspectAmendmentTask>>,
  binding: ReturnType<typeof amendmentGraph>,
) {
  return (
    target.bead.metadata["studio.graph"] === binding.handoff.revision &&
    target.bead.metadata["studio.approval"] === binding.approved &&
    isDeepStrictEqual(target.source, binding.handoff.target.source)
  );
}

export async function correctQueuedBead(
  record: Discovery,
  beadId: string,
  acceptance: string,
  evidence: string,
  reviewedRevision?: string,
) {
  const binding = amendmentGraph(record);
  const task = binding.tasks.find(({ key }) => key !== "root" && binding.graph[key] === beadId);
  if (task === undefined) {
    throw new Error("Choose a bead from this approved handoff");
  }

  const target = await inspectAmendmentTask(binding.handoff.target.source, beadId);
  if (target.blocked !== undefined) {
    throw new Error(target.blocked);
  }

  const { bead } = target;
  if (reviewedRevision !== undefined && bead.revision !== reviewedRevision) {
    throw new Error("The bead changed after review. Inspect its current acceptance criteria.");
  }

  const marker = acceptanceAmendment(bead);
  if (
    !belongsToHandoff(target, binding) ||
    knownTaskStatus(bead.status) !== TaskStatus.Open ||
    bead.assignee !== "" ||
    marker?.state === "held"
  ) {
    throw new Error("The bead is outside the approved handoff, held, or no longer unclaimed");
  }

  const prior =
    marker?.state === "applied"
      ? record.acceptanceAmendments?.find((approval) => matchesAmendmentApproval(bead, approval))
      : undefined;
  if (marker?.state === "applied" && prior === undefined) {
    throw new Error("The current amendment has no matching lead receipt");
  }

  if (!isDeepStrictEqual(task, approvedTask(bead, prior?.previous ?? bead.acceptance_criteria))) {
    throw new Error("The bead differs from the original approved task");
  }

  const proposed = amendedAcceptance.parse(acceptance);
  const reason = z.string().trim().min(1).max(2000).parse(evidence);
  const service = new AmendmentBeads(target.source);
  const discoveries = new Discoveries();
  const request = randomUUID();
  const approval = {
    id: request,
    bead: bead.id,
    request,
    previous: task.acceptance,
    reason,
    acceptance: proposed,
  };
  try {
    discoveries.change(record.id, (current) => {
      if (
        current.revision !== record.revision ||
        current.approved !== record.approved ||
        !isDeepStrictEqual(current.handoff, record.handoff) ||
        current.graph?.[task.key] !== bead.id
      ) {
        throw new Error("The selected handoff changed before the correction");
      }

      if (reviewedRevision !== undefined && proposed !== bead.acceptance_criteria) {
        current.acceptanceAmendments = [...(current.acceptanceAmendments ?? []), approval];
      }
    });
  } finally {
    discoveries.close();
  }
  if (reviewedRevision === undefined) {
    return await service.clarify(bead, { text: proposed, evidence: reason });
  }

  if (proposed === bead.acceptance_criteria) {
    return bead;
  }

  return await service.correct(bead, approval);
}

const decisionAttempt = z.object({
  id: z.uuid(),
  taskId: z.string().min(1),
  phase: z.enum(ExecutionPhase),
  revision: z.string().optional(),
  operatorDecisions: z.array(operatorDecisionSchema),
  bead: beadSchema,
});

async function decisionAttempts(projectId: string, ids: Iterable<string | undefined>) {
  const taskIds = [...new Set(Array.from(ids).filter((id) => id !== undefined))];
  if (taskIds.length === 0) {
    return [];
  }

  const producer = producerExecutionClient();
  const attempts: z.infer<typeof decisionAttempt>[] = [];
  const cursors = new Set<string>();
  let afterAttemptId = "";
  for (;;) {
    const page = await producer.listTaskDecisions({ projectId, taskIds, afterAttemptId });
    attempts.push(
      ...page.attempts.map((attempt) => {
        if (attempt.bead === undefined) {
          throw new Error("Producer returned a decision without its task record");
        }

        return decisionAttempt.parse({
          ...producerJsonObject.parse(toJson(TaskDecisionAttemptSchema, attempt)),
          bead: taskRecordBodyFromProto(attempt.bead),
        });
      }),
    );
    if (page.nextAttemptId === "") {
      return attempts;
    }

    if (cursors.has(page.nextAttemptId)) {
      throw new Error("Producer's decision cursor did not advance");
    }

    cursors.add(page.nextAttemptId);
    afterAttemptId = page.nextAttemptId;
  }
}

export async function amendmentBeads(record: Discovery) {
  const binding = amendmentGraph(record);
  const { handoff, graph, tasks } = binding;
  const attempts = await decisionAttempts(
    handoff.target.id,
    tasks.flatMap((task) => task.blockedBy.map((key) => graph[key])),
  );
  const eligible: { id: string; title: string; held: boolean }[] = [];
  for (const task of tasks) {
    const id = graph[task.key];
    if (id === undefined || task.key === "root") {
      continue;
    }

    const prerequisites = new Set(task.blockedBy.map((key) => graph[key]));
    const related = attempts.filter((row) => prerequisites.has(row.taskId));
    if (related.length === 0) {
      continue;
    }

    const target = await inspectAmendmentTask(handoff.target.source, id).catch((cause: unknown) => {
      if (cause instanceof ConnectError && cause.code === Code.NotFound) {
        return undefined;
      }

      throw cause;
    });
    if (target === undefined) {
      continue;
    }

    const { bead, blocked } = target;
    if (
      blocked !== undefined ||
      bead.assignee !== "" ||
      !belongsToHandoff(target, binding) ||
      !isDeepStrictEqual(bead.metadata["studio.task"], task) ||
      bead.title !== task.title ||
      bead.description !== task.description ||
      bead.acceptance_criteria !== task.acceptance
    ) {
      continue;
    }

    const saved = acceptanceAmendment(bead);
    const status = knownTaskStatus(bead.status);
    const held =
      status === TaskStatus.Deferred &&
      saved?.state === "held" &&
      related.some(
        (row) =>
          row.id === saved.attempt &&
          row.operatorDecisions.some((decision) => decision.id === saved.request),
      );
    const queued =
      status === TaskStatus.Open &&
      saved?.state !== "held" &&
      saved?.state !== "applied" &&
      related.some((row) => {
        const decision = pendingDecision(row);

        return (
          row.phase === ExecutionPhase.AwaitingDecision &&
          decision !== undefined &&
          decision.id !== saved?.request
        );
      });
    if (held || queued) {
      eligible.push({ id, title: bead.title, held });
    }
  }
  return eligible.sort((left, right) => Number(right.held) - Number(left.held));
}

export async function openAmendment(
  record: Discovery,
  beadId: string,
  choose?: (decisions: readonly OperatorDecision[]) => Promise<string | undefined>,
) {
  const binding = amendmentGraph(record);
  const { handoff, graph, tasks } = binding;
  const draft = tasks.find((task) => task.key !== "root" && graph[task.key] === beadId);
  if (draft === undefined) {
    throw new Error("Choose an implementation bead from this approved handoff");
  }

  const target = await inspectAmendmentTask(handoff.target.source, beadId);
  if (!belongsToHandoff(target, binding)) {
    throw new Error("The bead no longer belongs to the selected approved handoff");
  }

  const saved = acceptanceAmendment(target.bead);
  const related = await decisionAttempts(
    handoff.target.id,
    draft.blockedBy.map((key) => graph[key]),
  );
  const retained =
    saved === undefined
      ? undefined
      : related
          .find((row) => row.id === saved.attempt)
          ?.operatorDecisions.find((request) => request.id === saved.request);
  const available = related.flatMap((row) => {
    const decision =
      row.phase === ExecutionPhase.AwaitingDecision ? pendingDecision(row) : undefined;
    return decision === undefined || decision.id === saved?.request ? [] : [{ row, decision }];
  });
  const pinned = saved?.state === "held" || saved?.state === "applied";
  if (pinned && retained === undefined) {
    throw new Error("The recorded amendment's worker decision is unavailable");
  }

  let request = pinned ? retained?.id : undefined;
  if (request === undefined && available.length > 1) {
    if (choose === undefined) {
      throw new Error(
        "Several prerequisite decisions are pending. Choose which evidence to review.",
      );
    }

    request = await choose(available.map(({ decision }) => decision));
    if (request === undefined) {
      return undefined;
    }
  } else if (request === undefined) {
    request = available[0]?.decision.id ?? retained?.id;
  }

  const selected = available.find(({ decision }) => decision.id === request);
  const decision = selected?.decision ?? (retained?.id === request ? retained : undefined);
  const attemptId = selected?.row.id ?? saved?.attempt;
  if (decision === undefined || attemptId === undefined) {
    throw new Error(
      "No pending worker decision from a direct prerequisite in this approved handoff",
    );
  }

  const service = new AmendmentBeads(target.source);
  if (saved?.request === decision.id) {
    if (saved.state === "applied") {
      if (
        record.acceptanceAmendments?.some((approval) =>
          matchesAmendmentApproval(target.bead, approval),
        ) !== true
      ) {
        throw new Error(
          "The recorded amendment differs from its approval. Inspect the current bead.",
        );
      }

      throw new Error("This amendment is already applied");
    }

    if (saved.state === "released") {
      if (target.bead.acceptance_criteria !== saved.previous) {
        throw new Error(
          "The bead changed after its amendment was released. Inspect the current bead.",
        );
      }

      throw new Error("This amendment is already released");
    }

    if (target.blocked !== undefined) {
      throw new Error(target.blocked);
    }

    if (!isDeepStrictEqual(draft, approvedTask(target.bead))) {
      throw new Error(
        "The held bead differs from the originally approved task. Inspect the current bead.",
      );
    }

    if (knownTaskStatus(target.bead.status) !== TaskStatus.Deferred) {
      throw new Error("The amendment hold changed in Beads");
    }

    return {
      bead: target.bead,
      evidence: decision.question,
      service,
      source: target.source,
      decision,
      attemptId,
    };
  }

  if (target.blocked !== undefined) {
    throw new Error(target.blocked);
  }

  const current = (await decisionAttempts(handoff.target.id, [decision.binding.bead])).find(
    (row) => row.id === attemptId,
  );
  if (
    current?.phase !== ExecutionPhase.AwaitingDecision ||
    pendingDecision(current)?.id !== decision.id ||
    current.taskId !== decision.binding.bead ||
    current.revision !== decision.binding.revision
  ) {
    throw new Error("The selected worker decision changed. Reopen the amendment.");
  }

  await service.requireCurrent(current.bead, current.revision, attemptId);
  if (!isDeepStrictEqual(draft, approvedTask(target.bead))) {
    throw new Error(
      "The bead differs from its original approved task. Reconcile it before amending.",
    );
  }

  const bead = await service.hold(target.bead, { request: decision.id, attempt: attemptId });
  return { bead, evidence: decision.question, service, source: target.source, decision, attemptId };
}
