import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createServer } from "node:http";
import { Code, ConnectError } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { create, fromJson } from "@bufbuild/protobuf";
import { ExecutionStore } from "@lanej/indie/execution/store.ts";
import {
  changeRuntimeBead,
  deleteRuntimeBead,
  inspectRuntimeBead,
  isMissingRuntimeBead,
} from "@lanej/indie/execution/status-beads.ts";
import { stateDirectory } from "@lanej/indie/config/state.ts";
import type { NativeBead } from "@lanej/indie/tasks/service-contracts.ts";
import { producerRequestLimitBytes, projectFingerprint } from "@lanej/indie/integrations/producer-api.ts";
import { clearStaleSocket, lockSocket, prepareDirectory } from "../private-socket.ts";
import { approveManualMerge, retryAttempt } from "../runtime/cli.ts";
import { answerDecision } from "../runtime/decisions.ts";
import { ensureRuntime } from "../runtime/supervisor.ts";
import { ExecutionService, SubmitTaskGraphRequestSchema, TaskRecordSchema } from "./execution_pb.ts";
import { attemptSummary, executionStatus, protobufStruct } from "./status.ts";
import { projectMergePolicy, taskDecisions } from "./project-state.ts";
import { previewGuidance } from "./guidance.ts";
import { submissionQueue } from "./queue.ts";
import { accessTaskStore, taskRecordJson, validateTaskId } from "./task-store.ts";

function taskResponse(bead: NativeBead) {
  const task = protobufStruct(bead);
  return {
    task,
    record: fromJson(TaskRecordSchema, taskRecordJson(task), { ignoreUnknownFields: true }),
  };
}

export function requestSchedulerStop(): void {
  const store = new ExecutionStore();
  try {
    store.transaction(() => {
      const supervisor = store.supervisor();
      if (supervisor) store.setSupervisor({ ...supervisor, stop: true });
    });
  } finally {
    store.close();
  }
}

function attempts<T>(read: (store: ExecutionStore) => T): T {
  if (!lstatSync(join(stateDirectory(), "runtime.sqlite"), { throwIfNoEntry: false }))
    throw new ConnectError("No Producer attempts are retained", Code.NotFound);
  const store = new ExecutionStore(stateDirectory(), true);
  try {
    return read(store);
  } finally {
    store.close();
  }
}

export async function startExecutionService(path: string, stopControl?: () => void) {
  const uid = process.geteuid?.();
  if (uid === undefined) throw new Error("Producer API requires a Unix user identity");
  const requested = resolve(path);
  const directory = prepareDirectory(dirname(requested), uid);
  const storage = prepareDirectory(join(stateDirectory(), "producer-api"), uid);
  for (const dir of [directory, storage]) {
    const parent = lstatSync(dir);
    if (parent.uid !== uid || (parent.mode & 0o077) !== 0)
      throw new Error("Producer API requires a private directory owned by the current user");
  }
  const socket = join(directory, basename(requested));
  const releaseJournal = lockSocket(join(storage, "submissions.sqlite"));
  let releaseSocket: (() => void) | undefined;
  let queue: ReturnType<typeof submissionQueue> | undefined;
  let ownedSocket: ReturnType<typeof lstatSync> | undefined;
  let stopping = false;
  const active = new Set<Promise<unknown>>();
  const unlinkOwned = () => {
    const current = lstatSync(socket, { throwIfNoEntry: false });
    if (ownedSocket && current?.isSocket() && ownedSocket.dev === current.dev && ownedSocket.ino === current.ino)
      unlinkSync(socket);
  };
  try {
    releaseSocket = lockSocket(socket);
    await clearStaleSocket(socket, uid);
    const submissions = submissionQueue(join(storage, "submissions.sqlite"));
    queue = submissions;
    const server = createServer(
      connectNodeAdapter({
        grpc: false,
        grpcWeb: false,
        readMaxBytes: producerRequestLimitBytes,
        writeMaxBytes: 8 * 1024 * 1024,
        interceptors: [
          (next) => async (request) => {
            if (stopping) throw new ConnectError("Producer API is stopping", Code.Unavailable);
            const work = next(request);
            active.add(work);
            try {
              return await work;
            } catch (error) {
              if (error instanceof ConnectError) throw error;
              if (isMissingRuntimeBead(error)) {
                throw new ConnectError("Beads task not found", Code.NotFound);
              }
              throw new ConnectError(
                error instanceof Error ? error.message : "Producer operation failed",
                Code.FailedPrecondition,
              );
            } finally {
              active.delete(work);
            }
          },
        ],
        routes(router) {
          router.service(ExecutionService, {
            accessTaskStore,
            previewGuidance,
            listTaskDecisions(request) {
              if (request.taskIds.length === 0) return {};
              return attempts((store) => taskDecisions(store, request));
            },
            getProjectMergePolicy({ projectId }) {
              return projectMergePolicy(projectId);
            },
            setProjectMergePolicy(request) {
              return projectMergePolicy(request.projectId, request);
            },
            async inspectTask({ projectId, taskId, sourceFingerprint }) {
              if (projectId === "" || !/^[0-9a-f]{64}$/u.test(sourceFingerprint)) {
                throw new ConnectError("Provide the project and Beads authority fingerprint", Code.InvalidArgument);
              }
              validateTaskId(taskId);
              const { bead, blocked } = await inspectRuntimeBead({ project: projectId, id: taskId }, sourceFingerprint);
              return { ...taskResponse(bead), blocked };
            },
            async changeTask({ projectId, taskId, action, expectedRevision, sourceFingerprint }) {
              const target = { project: projectId, id: taskId };
              if (action.case === undefined || (action.case === "confirmDeleteTaskId" && action.value !== taskId))
                throw new ConnectError("Confirm deletion with the exact bead ID", Code.InvalidArgument);
              if (
                action.case === "confirmDeleteTaskId" &&
                expectedRevision === undefined &&
                sourceFingerprint === undefined
              ) {
                await deleteRuntimeBead(target);
                return {};
              }
              const before = await inspectRuntimeBead(target);
              if (
                (expectedRevision !== undefined && expectedRevision !== before.bead.revision) ||
                (sourceFingerprint !== undefined && sourceFingerprint !== projectFingerprint(before.source))
              )
                throw new ConnectError(
                  "The bead or its authority changed. Reload and review the current record.",
                  Code.FailedPrecondition,
                );
              const bead = await changeRuntimeBead(
                before,
                action.case === "closeReason"
                  ? { kind: "close", reason: action.value.trim() }
                  : action.case === "edit"
                    ? {
                        kind: "edit",
                        patch: {
                          title: action.value.title,
                          description: action.value.description,
                          acceptance_criteria: action.value.acceptanceCriteria,
                          priority: action.value.priority,
                        },
                      }
                    : { kind: "delete" },
              );
              return bead === undefined ? {} : taskResponse(bead);
            },
            getStatus({ includeDashboard, typedDashboard }) {
              return executionStatus(includeDashboard ?? true, submissions.pending(), typedDashboard === true);
            },
            listAttempts({ afterAttemptId, limit }) {
              try {
                return attempts((store) => {
                  const ordered = store.attempts().sort((a, b) => a.id.localeCompare(b.id));
                  const page = ordered
                    .filter((attempt) => attempt.id.localeCompare(afterAttemptId) > 0)
                    .slice(0, Math.min(limit || 50, 100) + 1);
                  if (page.length > Math.min(limit || 50, 100)) {
                    page.pop();
                    return { attempts: page.map(attemptSummary), nextAttemptId: page.at(-1)?.id ?? "" };
                  }
                  return { attempts: page.map(attemptSummary) };
                });
              } catch (error) {
                if (error instanceof ConnectError && error.code === Code.NotFound) return { attempts: [] };
                throw error;
              }
            },
            getAttempt({ attemptId }) {
              return attempts((store) => {
                const attempt = store.attempts().find((candidate) => candidate.id === attemptId);
                if (!attempt) throw new ConnectError("Producer attempt not found", Code.NotFound);
                return { attempt: attemptSummary(attempt) };
              });
            },
            async submitJob({ requestId, projectId, task }) {
              if (!task || task.blockedBy.length)
                throw new ConnectError("A job needs one task without prerequisites", Code.InvalidArgument);
              return {
                submission: await submissions.submit(
                  create(SubmitTaskGraphRequestSchema, {
                    requestId,
                    projectId,
                    title: task.title,
                    summary: task.description,
                    tasks: [task],
                  }),
                ),
              };
            },
            async submitTaskGraph(request) {
              return { submission: await submissions.submit(request) };
            },
            async submitApprovedTaskGraph({ graph }) {
              if (!graph?.handoff?.frozenSpecification || graph.handoff.specification !== undefined)
                throw new ConnectError("An approved graph requires a typed frozen specification", Code.InvalidArgument);
              return { submission: await submissions.submit(graph) };
            },
            getSubmission({ submissionId }) {
              return { submission: submissions.get(submissionId) };
            },
            async startScheduler() {
              await ensureRuntime();
              return {};
            },
            stopScheduler() {
              requestSchedulerStop();
              return {};
            },
            async retryAttempt({ attemptId, leadReason }) {
              await retryAttempt(attemptId, leadReason);
              return {};
            },
            async answerDecision({ attemptId, decisionId, answer, leadEvidence }) {
              const recorded = await answerDecision(attemptId, decisionId, answer, leadEvidence);
              return {
                receipt: { attemptId: recorded.attempt, decisionId: recorded.request, answeredAt: recorded.answeredAt },
                result: recorded,
              };
            },
            stopControl() {
              if (!stopControl) throw new ConnectError("Control shutdown is not available", Code.FailedPrecondition);
              setTimeout(stopControl, 25);
              return {};
            },
            async approveMerge({ attemptId, headSha }) {
              await approveManualMerge(attemptId, headSha);
              return {};
            },
          });
        },
      }),
    );
    // The startup probe may see the socket before the listen callback sets mode 0600.
    // Restrict creation as well, then restore the host mask before accepting work.
    const mask = process.umask();
    process.umask(mask | 0o077);
    try {
      await new Promise<void>((ready, reject) => {
        server.once("error", reject);
        server.listen(socket, () => {
          server.off("error", reject);
          try {
            ownedSocket = lstatSync(socket);
            chmodSync(socket, 0o600);
            ready();
          } catch (error) {
            server.close(() => reject(error instanceof Error ? error : new Error(String(error))));
          }
        });
      });
    } finally {
      process.umask(mask);
    }
    submissions.resume((error) => console.error("Unable to resume Producer submission", error));
    return {
      socket,
      async close() {
        stopping = true;
        const closing = new Promise<void>((ready, reject) => {
          server.close((error) => (error ? reject(error) : ready()));
          server.closeAllConnections();
        });
        try {
          await closing;
          await Promise.allSettled(active);
          await submissions.close();
        } finally {
          unlinkOwned();
          releaseSocket?.();
          releaseJournal();
        }
      },
    };
  } catch (error) {
    await queue?.close();
    unlinkOwned();
    releaseSocket?.();
    releaseJournal();
    throw error;
  }
}
