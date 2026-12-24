import { bindGraph } from "./guidance.ts";
import { Database } from "bun:sqlite";
import { closeSync, constants, lstatSync, openSync, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { producerJsonObject, projectFingerprint } from "@lanej/indie/integrations/producer-api.ts";
import { isDeepStrictEqual } from "node:util";
import { fromBinary, toBinary, toJson, type MessageInitShape } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { loadConfig } from "@lanej/indie/config.ts";
import { handoffTaskIds } from "@lanej/indie/execution/handoff-model.ts";
import { ExecutionBeads, verifyHeartbeatAuthority } from "@lanej/indie/execution/beads.ts";
import { ExecutionStore } from "@lanej/indie/execution/store.ts";
import { projectSchema, type RuntimeProject } from "@lanej/indie/execution/target.ts";
import { assertRuntimeProfile, profileDigest } from "@lanej/indie/execution/profile.ts";
import { verifyInteractiveTarget } from "@lanej/indie/execution/interactive-target.ts";
import { requireIntegration } from "@lanej/indie/integrations/availability.ts";
import { assertVerificationIsolation } from "@lanej/indie/execution/sandbox.ts";
import { draftSchema, planDigest, TaskDelivery } from "@lanej/indie/planning/plan.ts";
import { SpecStatus, specRecord } from "@lanej/indie/socrates/spec.ts";
import { handoffWorkers } from "@lanej/indie/execution/handoff.ts";
import { publisher } from "@lanej/indie/integrations/publisher-cli.ts";
import {
  FrozenSpecificationSchema,
  SubmissionState,
  SubmitTaskGraphRequestSchema,
  type SubmitTaskGraphRequest,
  type SubmissionSchema,
} from "./execution_pb.ts";

function normalizeSpecification(request: SubmitTaskGraphRequest): SubmitTaskGraphRequest {
  const handoff = request.handoff;
  if (!handoff?.frozenSpecification) return request;
  const { draft, ...record } = producerJsonObject.parse(
    toJson(FrozenSpecificationSchema, handoff.frozenSpecification, { alwaysEmitImplicit: true }),
  );
  if (draft === undefined) {
    throw new ConnectError("A frozen specification requires an approved draft", Code.InvalidArgument);
  }
  const approved = producerJsonObject.parse(draft);
  if (approved["deliveryPolicy"] !== undefined) {
    const policy = producerJsonObject.parse(approved["deliveryPolicy"]);
    if (policy["pullRequests"] !== "selected") delete policy["publish"];
    approved["deliveryPolicy"] = policy;
  }
  const specification = { ...record, status: SpecStatus.Frozen, draft: approved };
  const parsed = specRecord.safeParse(specification);
  if (!parsed.success) {
    throw new ConnectError("Invalid frozen specification", Code.InvalidArgument);
  }
  if (handoff.specification !== undefined) {
    const legacy = specRecord.safeParse(handoff.specification);
    if (!legacy.success || !isDeepStrictEqual(parsed.data, legacy.data)) {
      throw new ConnectError("The two forms of the approved specification differ", Code.InvalidArgument);
    }
  }
  return {
    ...request,
    handoff: { ...handoff, specification: handoff.specification ?? specification, frozenSpecification: undefined },
  };
}

type Receipt = MessageInitShape<typeof SubmissionSchema>;
type Row = {
  id: string;
  fingerprint: string;
  revision: string;
  project: string;
  state: SubmissionState;
  task_ids: string | null;
  detail: string | null;
  payload: Uint8Array;
};

function submissionFingerprint(request: SubmitTaskGraphRequest): string {
  return projectFingerprint(toJson(SubmitTaskGraphRequestSchema, request));
}

function isRenewedApproval(row: Row, request: SubmitTaskGraphRequest, fingerprint: string): boolean {
  if (row.state !== SubmissionState.FAILED || row.task_ids !== null) return false;
  const original = fromBinary(SubmitTaskGraphRequestSchema, row.payload);
  const handoff = original.handoff;
  const specification = handoff?.specification;
  const approvalAt = request.handoff?.specification?.["approvalAt"];
  if (
    !handoff ||
    specification?.["status"] !== SpecStatus.Frozen ||
    typeof specification["approvalAt"] !== "string" ||
    typeof approvalAt !== "string"
  )
    return false;
  return (
    submissionFingerprint({
      ...original,
      handoff: { ...handoff, specification: { ...specification, approvalAt } },
    }) === fingerprint
  );
}

export function submissionQueue(path: string) {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.uid !== process.geteuid?.() || (existing.mode & 0o077) !== 0))
    throw new Error("Producer submission journal must be a private, owned file");
  closeSync(openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600));
  const db = new Database(path, { strict: true });
  db.exec(`CREATE TABLE IF NOT EXISTS submissions (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL,
    revision TEXT NOT NULL UNIQUE, project TEXT NOT NULL, state INTEGER NOT NULL,
    task_ids TEXT, detail TEXT, payload BLOB NOT NULL
  ) STRICT;`);
  const byId = db.query<Row, [string]>("SELECT * FROM submissions WHERE id=?");
  const byRequest = db.query<Row, [string]>("SELECT * FROM submissions WHERE request_id=?");
  const byRevision = db.query<Row, [string]>("SELECT * FROM submissions WHERE revision=?");
  const save = db.query("UPDATE submissions SET state=?, task_ids=?, detail=? WHERE id=?");
  const running = new Map<string, Promise<Receipt>>();
  let closed = false;
  let serial: Promise<unknown> = Promise.resolve();
  const receipt = (row: Row): Receipt => ({
    submissionId: row.id,
    projectId: row.project,
    state: row.state,
    graphId: row.revision,
    taskIds: row.task_ids === null ? {} : (JSON.parse(row.task_ids) as Record<string, string>),
    detail: row.detail ?? undefined,
  });
  const get = (id: string) => {
    const row = byId.get(id);
    if (!row) throw new ConnectError("Producer submission not found", Code.NotFound);
    return receipt(row);
  };
  async function materialize(
    request: SubmitTaskGraphRequest,
    row: Row,
    draft: ReturnType<typeof draftSchema.parse>,
  ): Promise<Receipt> {
    const config = await loadConfig();
    const target = config.runtime.projects.find((project) => project.source.projectId === request.projectId);
    if (!target || !config.runtime.enabled || target.source.reviewOnly)
      throw new ConnectError("Configure a writable Producer runtime project", Code.FailedPrecondition);
    const project: RuntimeProject = projectSchema.parse({
      ...target,
      id: request.projectId,
      root: realpathSync(target.root),
      profileDigest: profileDigest(config),
    });
    const draftDigest = planDigest(draft);
    const handoff = request.handoff;
    if (handoff && (handoff.digest !== draftDigest || handoff.projectFingerprint !== projectFingerprint(project)))
      throw new ConnectError("The approved plan or Producer project authority changed", Code.FailedPrecondition);
    const workers = handoffWorkers(config, draft);
    const specification = handoff?.specification && specRecord.parse(handoff.specification);
    const placement = handoff?.interactive;
    const interactive = placement && { session: placement.session, socket: placement.socket, tab: placement.tab };
    const store = new ExecutionStore();
    let ids: Record<string, string> | undefined;
    let attempted = row.task_ids !== null;
    try {
      const prior = store.intent(row.revision);
      if (prior && project.guidance && !prior.guidance)
        throw new Error("Retained graph predates guidance. Review it as a new revision.");
      const guidance = await bindGraph(
        project,
        row.revision,
        draftDigest,
        draft.tasks,
        handoff,
        prior?.guidance ?? store.guidance(row.revision),
      );
      if (guidance && !prior) store.saveGuidance(row.revision, guidance);
      await requireIntegration(config, "worktrees");
      await assertRuntimeProfile(config, workers);
      await verifyHeartbeatAuthority(project);
      await assertVerificationIsolation(project.root, project.verificationReadPaths);
      if (draft.tasks.some((task) => task.delivery === TaskDelivery.PullRequest)) {
        await requireIntegration(config, "publisher");
        await publisher(project.root, "pr", "instructions");
      }
      if (interactive) await verifyInteractiveTarget(interactive);
      store.validateEnrollment(project);
      const service = new ExecutionBeads(project.source);
      if (prior) {
        if (
          prior.digest !== draftDigest ||
          (prior.project !== undefined && prior.project !== request.projectId) ||
          !isDeepStrictEqual(prior.interactive, interactive) ||
          !isDeepStrictEqual(prior.workers, workers) ||
          !isDeepStrictEqual(prior.specification, specification) ||
          prior.revisesRoot !== handoff?.revisesRoot ||
          (prior.target !== undefined && !isDeepStrictEqual(prior.target, project))
        )
          throw new Error("A different Producer handoff is retained for this graph");
        ids = prior.ids;
        attempted = true;
      } else {
        ids = handoffTaskIds(await service.prefix(), row.revision, draft);
        store.saveIntent(row.revision, {
          digest: draftDigest,
          guidance,
          ids,
          project: project.id,
          target: project,
          draft,
          workers,
          specification,
          interactive,
          revisesRoot: handoff?.revisesRoot,
        });
      }
      save.run(SubmissionState.ACCEPTED, JSON.stringify(ids), null, row.id);
      const recover = attempted;
      attempted = true;
      await service.createGraph(
        row.revision,
        draftDigest,
        request.title,
        draft,
        ids,
        !!interactive,
        workers,
        specification,
        handoff?.revisesRoot,
        recover,
      );
      store.enroll(project);
      save.run(SubmissionState.ENQUEUED, JSON.stringify(ids), null, row.id);
    } catch (error) {
      save.run(
        attempted ? SubmissionState.UNCERTAIN : SubmissionState.FAILED,
        ids === undefined ? row.task_ids : JSON.stringify(ids),
        (error instanceof Error ? error.message : "Unable to enqueue work").slice(0, 1500),
        row.id,
      );
    } finally {
      store.close();
    }
    return get(row.id);
  }
  function submit(request: SubmitTaskGraphRequest): Promise<Receipt> {
    request = normalizeSpecification(request);
    if (closed) throw new ConnectError("Producer API is stopping", Code.Unavailable);
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(request.requestId) || !request.title.trim() || request.title.length > 200)
      throw new ConnectError("Expected a request ID and graph title", Code.InvalidArgument);
    if (request.handoff && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(request.handoff.revision))
      throw new ConnectError("Invalid approved plan revision", Code.InvalidArgument);
    const draft = draftSchema.safeParse({
      summary: request.summary,
      ...(request.pullRequestMerge === undefined ? {} : { pullRequestMerge: request.pullRequestMerge }),
      tasks: request.tasks.map(
        ({
          key,
          title,
          description,
          acceptance,
          blockedBy,
          owns,
          check,
          requirements,
          hold,
          delivery,
          assignment,
          checkConfigured,
        }) => ({
          key,
          title,
          description,
          acceptance,
          blockedBy,
          owns,
          requirements,
          ...(!checkConfigured && check.length === 0 ? {} : { check }),
          ...(hold === undefined ? {} : { hold }),
          ...(delivery === undefined ? {} : { delivery }),
          ...(assignment ? { assignment: { capability: assignment.capability, reasoning: assignment.reasoning } } : {}),
        }),
      ),
    });
    if (!draft.success || draft.data.tasks.length === 0)
      throw new ConnectError(
        draft.success ? "A graph must contain at least one task" : draft.error.message,
        Code.InvalidArgument,
      );
    const fingerprint = submissionFingerprint(request);
    let row = byRequest.get(request.requestId);
    if (!row) {
      const revision = request.handoff?.revision ?? randomUUID();
      if (byRevision.get(revision)) throw new ConnectError("Graph revision is already retained", Code.AlreadyExists);
      const id = randomUUID();
      db.query("INSERT INTO submissions VALUES (?,?,?,?,?,?,NULL,NULL,?)").run(
        id,
        request.requestId,
        fingerprint,
        revision,
        request.projectId,
        SubmissionState.ACCEPTED,
        toBinary(SubmitTaskGraphRequestSchema, request),
      );
      row = byId.get(id);
      if (!row) throw new Error("Submission journal did not retain the accepted request");
    } else if (row.fingerprint !== fingerprint) {
      if (running.has(row.id) || !isRenewedApproval(row, request, fingerprint))
        throw new ConnectError("Submission request ID already has different inputs", Code.AlreadyExists);
      const payload = toBinary(SubmitTaskGraphRequestSchema, request);
      db.query("UPDATE submissions SET fingerprint=?, payload=?, state=?, detail=NULL WHERE id=?").run(
        fingerprint,
        payload,
        SubmissionState.ACCEPTED,
        row.id,
      );
      row = { ...row, fingerprint, payload, state: SubmissionState.ACCEPTED, detail: null };
    }
    if (row.state === SubmissionState.ENQUEUED) return Promise.resolve(receipt(row));
    const id = row.id;
    const previous = running.get(id);
    if (previous) return previous;
    const retained = row;
    const work = serial
      .then(() => materialize(request, retained, draft.data))
      .catch((error: unknown) => {
        save.run(
          retained.task_ids !== null ? SubmissionState.UNCERTAIN : SubmissionState.FAILED,
          retained.task_ids,
          (error instanceof Error ? error.message : "Unable to enqueue work").slice(0, 1500),
          id,
        );
        return get(id);
      })
      .finally(() => {
        running.delete(id);
      });
    serial = work.catch(() => {});
    running.set(id, work);
    return work;
  }
  return {
    resume(reportError: (error: unknown) => void) {
      for (const row of db
        .query<Row, [number]>("SELECT * FROM submissions WHERE state=? ORDER BY rowid")
        .all(SubmissionState.ACCEPTED))
        void submit(fromBinary(SubmitTaskGraphRequestSchema, row.payload)).catch(reportError);
    },
    submit,
    get,
    pending: () =>
      db.query<{ count: number }, []>("SELECT count(*) AS count FROM submissions WHERE state IN (1,4)").get()?.count ??
      0,
    async close() {
      closed = true;
      await Promise.allSettled(running.values());
      db.close();
    },
  };
}
