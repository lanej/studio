import { test, expect } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Code } from "@connectrpc/connect";
import { taskStoreFetch } from "@lanej/indie/tasks/producer-store.ts";
import { producerExecutionClient, projectFingerprint } from "@lanej/indie/integrations/producer-api.ts";
import { ExecutionPhase, ExecutionStore, executionSchema } from "@lanej/indie/execution/store.ts";
import { TaskStoreOperation, SchedulerState, SubmissionState } from "../execution-api/execution_pb.ts";

const launcher = new URL("../scripts/producer", import.meta.url).pathname;

test("the default CLI uses the installed socket, retains submissions and leaves scheduling separately controllable", async () => {
  const directory = await mkdtemp("/tmp/studio-execution-");
  const state = join(directory, "state");
  const socket = join(state, "producer-api", "control.sock");
  const config = join(directory, "config.json");
  const projectId = randomUUID();
  let remoteReads = 0;
  const remoteWrites: unknown[] = [];
  const beads = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (
        request.headers.get("authorization") !== "Bearer fixture-token" ||
        request.headers.get("bd-project-id") !== projectId
      )
        return Response.json({ status: 403 }, { status: 403 });
      remoteReads++;
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === "/v0/beads/issues/malformed-metadata") {
        return Response.json({
          id: "malformed-metadata",
          title: "Invalid task",
          status: "open",
          revision: "44",
          metadata: [1, 2],
        });
      }
      if (pathname === "/v0/beads/issues") {
        if (searchParams.get("cursor") === "opaque-cursor") {
          return Response.json({ items: [], has_more: false });
        }
        return Response.json({
          items: [{ id: "fixture-1", title: "Listed task", status: "open", metadata: [1, 2] }],
          has_more: true,
          next_cursor: "opaque-cursor",
        });
      }
      if (request.method !== "GET") remoteWrites.push(await request.json());
      if (request.method === "PATCH") {
        if (pathname.endsWith("/fixture-2")) {
          return Response.json(
            {
              status: 409,
              code: "precondition_failed",
              param: "expected_assignee",
              expected_assignee: "",
              actual_assignee: "other",
              item_index: 0,
            },
            { status: 409 },
          );
        }
        return Response.json({
          issue: {
            id: "fixture-1",
            title: "Set title",
            status: "open",
            revision: "44",
            dependencies: [],
            issue_type: "task",
            close_reason: "done",
          },
          changed: true,
          revision: "44",
        });
      }
      return Response.json({ requested: new URL(request.url).pathname });
    },
  });
  const tokenFile = join(directory, "service-token");
  const source = { url: beads.url.origin, projectId, tokenFile };
  const env = { ...process.env, STUDIO_CONFIG: config, STUDIO_STATE_DIR: state, STUDIO_PRODUCER_SOCKET: socket };
  await writeFile(tokenFile, "fixture-token\n", { mode: 0o600 });
  await writeFile(config, JSON.stringify({ beadsService: source }));
  let service: ReturnType<typeof serve> | undefined;
  const cli = async (args: string[], executable = launcher) => {
    const invocation = Bun.spawn([executable, ...args], { env, stdout: "pipe", stderr: "pipe" });
    return {
      stdout: await new Response(invocation.stdout).text(),
      stderr: await new Response(invocation.stderr).text(),
      code: await invocation.exited,
    };
  };
  const client = () => producerExecutionClient(socket);
  function serve() {
    return Bun.spawn([launcher, "api", "serve"], { env, stdout: "ignore", stderr: "pipe" });
  }
  async function ready() {
    const deadline = Date.now() + 4000;
    for (;;) {
      try {
        return await client().getStatus({}, { timeoutMs: 250 });
      } catch (error) {
        if (Date.now() >= deadline) throw new Error("Producer control service did not start", { cause: error });
        await Bun.sleep(25);
      }
    }
  }
  try {
    const unavailable = await cli(["status", "--json"]);
    expect(unavailable.code).not.toBe(0);
    expect(unavailable.stderr).toContain("Producer API is unavailable");
    service = serve();
    expect((await ready()).scheduler).toBe(SchedulerState.STOPPED);
    const cliStatus = await cli(["status", "--json"]);
    expect(cliStatus.code).toBe(0);
    expect(JSON.parse(cliStatus.stdout)).toMatchObject({ schedulerState: "stopped", pendingSubmissions: 0 });

    const oversized = randomUUID();
    const recent = randomUUID();
    const decisionId = randomUUID();
    const store = new ExecutionStore(state);
    try {
      const attempt = { project: projectId, profile: "personal" };
      store.saveAttempt(
        executionSchema.parse({
          ...attempt,
          id: oversized,
          phase: ExecutionPhase.Complete,
          message: "x".repeat(9 * 1024 * 1024),
        }),
      );
      store.saveAttempt(
        executionSchema.parse({
          ...attempt,
          id: recent,
          phase: ExecutionPhase.Queued,
          message: "Recent queued attempt",
          bead: { id: "fixture-decisions", title: "Decision task", status: "in_progress", revision: "17" },
          revision: "17",
          operatorDecisions: [
            {
              id: decisionId,
              question: "Which color was approved?",
              at: "2026-12-12T10:00:00Z",
              binding: {
                project: projectId,
                bead: "fixture-decisions",
                revision: "17",
                launchToken: randomUUID(),
                contract: "a".repeat(64),
              },
            },
          ],
        }),
      );
    } finally {
      store.close();
    }
    const compact = await client().getStatus({ includeDashboard: false });
    expect(compact).toMatchObject({ scheduler: SchedulerState.STOPPED, queuedAttempts: 1, pendingSubmissions: 0 });
    expect(compact.dashboard).toBeUndefined();
    const dashboard = await cli(["status", "--json"]);
    expect(dashboard.code).toBe(0);
    expect(JSON.parse(dashboard.stdout)).toMatchObject({
      schedulerState: "stopped",
      omittedAttempts: 1,
      attempts: [{ id: recent }],
    });
    const indie = new URL("scripts/indie", import.meta.resolve("@lanej/indie/package.json")).pathname;
    const indieStatus = await cli(["runtime", "status", "--json"], indie);
    expect(indieStatus.code).toBe(0);
    expect(JSON.parse(indieStatus.stdout)).toEqual(JSON.parse(dashboard.stdout));
    expect((await client().listAttempts({})).attempts.map(({ attemptId }) => attemptId)).toContain(oversized);

    const read = await client().accessTaskStore({
      projectId,
      sourceFingerprint: projectFingerprint(source),
      operation: TaskStoreOperation.CONTEXT,
    });
    expect(read.status).toBe(200);
    expect(remoteReads).toBe(1);
    await expect(
      client().accessTaskStore({
        projectId,
        sourceFingerprint: "another-scope",
        operation: TaskStoreOperation.CONTEXT,
      }),
    ).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(remoteReads).toBe(1);
    await expect(
      client().inspectTask({ projectId, taskId: "invalid id", sourceFingerprint: projectFingerprint(source) }),
    ).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: "Invalid task ID" });
    expect(remoteReads).toBe(1);

    const sourceFingerprint = projectFingerprint(source);
    const guards = {
      expectedVersion: "42",
      expectedStatus: "open",
      expectedAssignee: "",
      patch: { title: "Set title" },
    };
    await client().accessTaskStore({
      projectId,
      sourceFingerprint,
      operation: TaskStoreOperation.UPDATE,
      taskId: "fixture-1",
      write: { case: "update", value: { actor: "studio", operation: guards } },
    });
    expect(remoteWrites[0]).toEqual({
      actor: "studio",
      expected_version: "42",
      expected_status: "open",
      expected_assignee: "",
      patch: { title: "Set title" },
    });
    await expect(
      client().accessTaskStore({
        projectId,
        sourceFingerprint,
        operation: TaskStoreOperation.APPLY,
        write: { case: "update", value: { actor: "studio", operation: guards } },
      }),
    ).rejects.toMatchObject({ code: Code.InvalidArgument });
    await client().accessTaskStore({
      projectId,
      sourceFingerprint,
      operation: TaskStoreOperation.APPLY,
      write: {
        case: "apply",
        value: {
          actor: "studio",
          items: [
            { item: { case: "create", value: { key: "new", title: "New task" } } },
            {
              item: {
                case: "depAdd",
                value: {
                  source: { reference: { case: "key", value: "new" } },
                  target: { reference: { case: "id", value: "fixture-1" } },
                  type: "parent-child",
                },
              },
            },
          ],
        },
      },
    });
    expect(remoteWrites).toHaveLength(2);
    expect(remoteWrites[1]).toEqual({
      actor: "studio",
      items: [
        { kind: "create", create: { key: "new", title: "New task" } },
        { kind: "dep_add", dep_add: { source: { key: "new" }, target: { id: "fixture-1" }, type: "parent-child" } },
      ],
    });

    const forwarded = {
      actor: "studio",
      expected_version: "43",
      expected_status: "open",
      expected_assignee: "",
      patch: { metadata: { merge: { "studio.fixture": ["sample", null] } } },
    };
    const proxied = await taskStoreFetch(
      source,
      socket,
    )(
      new Request(beads.url.origin + "/v0/beads/issues/fixture-1", {
        method: "PATCH",
        body: JSON.stringify(forwarded),
      }),
    );
    expect(proxied.status).toBe(200);
    expect(await proxied.json()).toMatchObject({
      issue: { id: "fixture-1", dependencies: [], issue_type: "task", close_reason: "done" },
      changed: true,
      revision: "44",
    });
    expect(remoteWrites[2]).toEqual(forwarded);
    const fetchTaskStore = taskStoreFetch(source, socket);
    await expect(
      fetchTaskStore(new Request(new URL("/v0/beads/issues/malformed-metadata", beads.url))),
    ).rejects.toMatchObject({ code: Code.DataLoss, rawMessage: "Beads returned invalid task metadata" });
    const listURL = new URL("/v0/beads/issues", beads.url);
    const list = await (await fetchTaskStore(new Request(listURL))).json();
    expect(list).toMatchObject({ items: [{ id: "fixture-1" }], has_more: true, next_cursor: "opaque-cursor" });
    expect(list.items[0]).not.toHaveProperty("dependencies");
    listURL.searchParams.set("cursor", list.next_cursor);
    expect(await (await fetchTaskStore(new Request(listURL))).json()).toEqual({ items: [], has_more: false });
    const conflict = await fetchTaskStore(
      new Request(new URL("/v0/beads/issues/fixture-2", beads.url), {
        method: "PATCH",
        body: JSON.stringify(forwarded),
      }),
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      param: "expected_assignee",
      expected_assignee: "",
      actual_assignee: "other",
      item_index: 0,
    });
    const typedDashboard = await client().getStatus({ typedDashboard: true });
    expect(typedDashboard.dashboard).toBeUndefined();
    expect(typedDashboard.snapshot?.attempts.map(({ id }) => id)).toEqual([recent]);

    const decisions = await client().listTaskDecisions({ projectId, taskIds: ["fixture-decisions"] });
    expect(decisions.attempts).toMatchObject([
      {
        id: recent,
        taskId: "fixture-decisions",
        revision: "17",
        bead: { id: "fixture-decisions" },
        operatorDecisions: [{ id: decisionId, question: "Which color was approved?" }],
      },
    ]);
    expect(
      (await client().listTaskDecisions({ projectId: randomUUID(), taskIds: ["fixture-decisions"] })).attempts,
    ).toEqual([]);
    const task = { key: "first", title: "First task", description: "Build it", acceptance: "Tests pass" };
    const cycle = {
      requestId: "invalid",
      projectId,
      title: "Cycle",
      summary: "Invalid dependency",
      tasks: [{ ...task, blockedBy: ["first"] }],
    };
    await expect(client().submitTaskGraph(cycle)).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(
      client().submitApprovedTaskGraph({ graph: { ...cycle, handoff: { frozenSpecification: { version: 1 } } } }),
    ).rejects.toMatchObject({
      code: Code.InvalidArgument,
      rawMessage: "A frozen specification requires an approved draft",
    });
    // A standalone Beads source grants task access, but does not enroll a project for execution.
    const command = { requestId: "same-job", projectId, task };
    const response = await client().submitJob(command);
    const submission = response.submission;
    expect(submission?.state).toBe(SubmissionState.FAILED);
    if (!submission) throw new Error("No retained submission receipt");
    await expect(client().submitJob({ ...command, task: { ...task, title: "Changed" } })).rejects.toMatchObject({
      code: Code.AlreadyExists,
    });

    await client().stopScheduler({});
    expect((await client().getStatus({})).scheduler).toBe(SchedulerState.STOPPED);
    await client().stopControl({});
    expect(await service.exited).toBe(0);
    service = serve();
    await ready();
    expect((await client().getSubmission({ submissionId: submission.submissionId })).submission).toEqual(submission);
    expect((await client().submitJob(command)).submission).toEqual(submission);
  } finally {
    if (service?.exitCode === null) {
      service.kill("SIGTERM");
      await service.exited;
    }
    beads.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);

test("graph submissions retain their identities across lost replies, restart and renewed approval after failure", async () => {
  const directory = await mkdtemp("/tmp/studio-enqueue-");
  const state = join(directory, "state");
  const socket = join(state, "producer-api", "control.sock");
  const config = join(directory, "config.json");
  const agent = join(directory, "agent");
  const repository = join(directory, "repository");
  const tokenFile = join(directory, "service-token");
  const projectId = randomUUID();
  const scopes = { project_id: projectId, database: "fixture", backend: "dolt", dolt_mode: "server" };
  const records = new Map<string, Record<string, unknown>>();
  const edges: { issue_id: string; depends_on_id: string; type: string }[] = [];
  let writes = 0;
  const beads = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== "Bearer graph-fixture-token")
        return Response.json({ code: "forbidden" }, { status: 403 });
      const url = new URL(request.url);
      if (url.pathname === "/v0/beads/context")
        return Response.json({
          ...scopes,
          capabilities: ["project.enforce", "issues.get", "issues.create", "issues.update"],
        });
      if (url.pathname === "/v0/beads/config/issue_prefix") return Response.json({ value: "fixture" });
      if (url.pathname === "/v0/beads/issues:batchApply") {
        const body = (await request.json()) as {
          items: (
            | { create: { id: string; key: string; title: string; metadata: Record<string, unknown> } }
            | { dep_add: { source: { key: string }; target: { key: string }; type: string } }
          )[];
        };
        const keys = new Map<string, string>();
        for (const item of body.items) {
          if ("create" in item) {
            const { key, ...issue } = item.create;
            if (records.has(issue.id)) return Response.json({ code: "exists" }, { status: 409 });
            keys.set(key, issue.id);
            records.set(issue.id, { assignee: "", ...issue, revision: "1" });
          }
        }
        for (const item of body.items) {
          if ("dep_add" in item) {
            const edge = item.dep_add;
            const source = keys.get(edge.source.key);
            const target = keys.get(edge.target.key);
            if (!source || !target) throw new Error("Invalid fixture edge");
            edges.push({ issue_id: source, depends_on_id: target, type: edge.type });
          }
        }
        writes++;
        if (writes === 2) return Response.json({ code: "lost_response" }, { status: 503 });
        return Response.json({ keys: Object.fromEntries(keys) });
      }
      if (url.pathname === "/v0/beads/dependencies") {
        const query = url.searchParams.getAll("issue_id");
        return Response.json({ items: edges.filter((edge) => query.includes(edge.issue_id)), missing: [] });
      }
      if (url.pathname === "/v0/beads/ready") return Response.json({ items: [], has_more: false });
      const issue = records.get(url.pathname.split("/").at(-1) ?? "");
      if (issue && request.method === "PATCH") {
        const body = (await request.json()) as {
          expected_version: string;
          expected_assignee: string;
          expected_status: string;
          patch: { acceptance_criteria: string; metadata: { merge: Record<string, unknown> } };
        };
        if (
          body.expected_version !== issue["revision"] ||
          body.expected_assignee !== issue["assignee"] ||
          body.expected_status !== issue["status"]
        )
          return Response.json({ code: "version_conflict" }, { status: 409 });
        issue["acceptance_criteria"] = body.patch.acceptance_criteria;
        issue["metadata"] = { ...(issue["metadata"] as Record<string, unknown>), ...body.patch.metadata.merge };
        issue["revision"] = "2";
        return Response.json({ issue, revision: "2" });
      }
      return issue ? Response.json(issue) : Response.json({ code: "not_found" }, { status: 404 });
    },
  });
  const bd = join(directory, "fixture-bd");
  const denyHeartbeat = join(directory, "deny-heartbeat");
  const run = (args: string[]) => Bun.spawn([launcher, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const env = {
    ...process.env,
    STUDIO_CONFIG: config,
    STUDIO_STATE_DIR: state,
    STUDIO_PRODUCER_SOCKET: socket,
    PI_CODING_AGENT_DIR: agent,
    OPENAI_API_KEY: "fixture-key-unused-for-model-requests",
    PATH: `${new URL("../scripts/", import.meta.url).pathname}:${process.env["PATH"] ?? ""}`,
  };
  const model = { provider: "openai", model: "gpt-4.1", reasoning: "off" };
  await mkdir(agent);
  await mkdir(repository);
  const git = (args: string[]) => {
    const result = Bun.spawnSync(
      [
        "git",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd: repository },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  };
  git(["init", "--initial-branch=main"]);
  git(["commit", "--allow-empty", "-m", "fixture"]);
  await writeFile(
    bd,
    `#!/bin/sh\nif [ -e '${denyHeartbeat}' ]; then exit 1; fi\nprintf '%s\\n' '${JSON.stringify(scopes)}'\n`,
    { mode: 0o700 },
  );
  await writeFile(tokenFile, "graph-fixture-token\n", { mode: 0o600 });
  await writeFile(
    config,
    JSON.stringify({
      integrations: { worktrees: { enabled: true, executable: process.execPath }, zellij: { enabled: false } },
      profile: { lead: model, worker: model, reviewer: model, explorer: model },
      runtime: {
        enabled: true,
        pollMs: 1000,
        projects: [
          {
            root: repository,
            base: "main",
            beadsExecutable: bd,
            beadsWorkspace: directory,
            beadsDatabase: "fixture",
            source: { url: beads.url.origin, projectId, tokenFile },
          },
        ],
      },
    }),
  );
  let service = run(["api", "serve"]);
  const client = () => producerExecutionClient(socket);
  const ready = async () => {
    const deadline = Date.now() + 4_000;
    for (;;) {
      try {
        return await client().getStatus({}, { timeoutMs: 250 });
      } catch (error) {
        if (Date.now() >= deadline) throw new Error("Producer API failed to become ready", { cause: error });
        await Bun.sleep(25);
      }
    }
  };
  const task = { key: "first", title: "First", description: "First task", acceptance: "Build passes" };
  try {
    expect((await ready()).scheduler).toBe(SchedulerState.STOPPED);
    const policy = await client().getProjectMergePolicy({ projectId });
    expect(policy.policy?.origin).toBe("configuration");
    const policyChange = {
      projectId,
      sourceFingerprint: projectFingerprint({ url: beads.url.origin, projectId, tokenFile }),
      actor: "fixture-lead",
      reason: "Hold automatic merge during review",
    };
    await expect(
      client().setProjectMergePolicy({
        ...policyChange,
        sourceFingerprint: "stale",
        action: { case: "enabled", value: false },
      }),
    ).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(
      (
        await client().setProjectMergePolicy({
          ...policyChange,
          action: { case: "enabled", value: false },
        })
      ).policy,
    ).toMatchObject({ enabled: false, override: { actor: "fixture-lead", reason: policyChange.reason } });
    expect(
      (
        await client().setProjectMergePolicy({
          ...policyChange,
          action: { case: "restoreDefault", value: true },
        })
      ).policy?.override,
    ).toBeUndefined();

    const file = join(directory, "task.json");
    await writeFile(file, JSON.stringify(task));
    const invocation = run(["enqueue", "job", file, "--project", projectId, "--request-id", "job"]);
    const stdout = await new Response(invocation.stdout).text();
    expect(await invocation.exited).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ state: SubmissionState.ENQUEUED });
    const graph = {
      requestId: "graph",
      projectId,
      title: "Both tasks",
      summary: "Run the prerequisite first",
      tasks: [task, { ...task, key: "second", title: "Second", blockedBy: ["first"] }],
    };
    const { submission } = await client().submitTaskGraph(graph);
    expect(submission).toMatchObject({ state: SubmissionState.ENQUEUED });
    if (!submission?.taskIds["first"] || !submission.taskIds["second"]) throw new Error("Missing confirmed task IDs");
    expect(edges).toContainEqual({
      issue_id: submission.taskIds["second"],
      depends_on_id: submission.taskIds["first"],
      type: "blocks",
    });
    expect(writes).toBe(2);
    await client().stopControl({});
    expect(await service.exited).toBe(0);
    service = run(["api", "serve"]);
    expect((await ready()).scheduler).toBe(SchedulerState.STOPPED);
    expect((await client().submitTaskGraph(graph)).submission).toEqual(submission);
    expect(writes).toBe(2);
    const indie = new URL(".", import.meta.resolve("@lanej/indie/package.json"));
    const handoff = join(directory, "indie-handoff.ts");
    await writeFile(
      handoff,
      `import { Discoveries } from ${JSON.stringify(new URL("discovery/store.ts", indie).href)};
import { HandoffPhase } from ${JSON.stringify(new URL("discovery/model.ts", indie).href)};
import { ExecutionStore } from ${JSON.stringify(new URL("execution/store.ts", indie).href)};
import { handoffTaskIds } from ${JSON.stringify(new URL("execution/handoff-model.ts", indie).href)};
import { approveHandoff, handoffTarget } from ${JSON.stringify(new URL("execution/handoff.ts", indie).href)};
import { correctQueuedBead } from ${JSON.stringify(new URL("execution/amendment.ts", indie).href)};
import { loadConfig } from ${JSON.stringify(new URL("config.ts", indie).href)};
import { draftSchema, planDigest } from ${JSON.stringify(new URL("planning/plan.ts", indie).href)};
import { readySpecification } from ${JSON.stringify(new URL("tests/fixtures/socrates.ts", indie).href)};
import { coverageToken, specificationToken } from ${JSON.stringify(new URL("socrates/assessment.ts", indie).href)};
import { producerExecutionClient, projectFingerprint } from ${JSON.stringify(new URL("integrations/producer-api.ts", indie).href)};
import { rm, writeFile } from "node:fs/promises";
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
const discoveries = new Discoveries();
const store = new ExecutionStore();
try {
  const retryPath = ${JSON.stringify(denyHeartbeat)};
  const retry = discoveries.create(${JSON.stringify(repository)}, crypto.randomUUID(), "Retry a failed approval");
  const retryDraft = draftSchema.parse({ summary: "Approve again after a definite failure", tasks: [
    { ...${JSON.stringify(task)}, delivery: "local", requirements: ["R1"] },
  ] });
  function reviewWithDecisions(id, count) {
    return discoveries.change(id, (row) => {
      const specification = readySpecification(row.revision);
      const wide = "界".repeat(1900);
      specification.draft.decisions.push(...Array.from({ length: count }, (_, index) => ({
        id: "D" + String(index + 21), disposition: "resolved", basis: "decided",
        decision: "Retain " + wide, evidence: "Observed " + wide, uncertainty: wide,
      })));
      specification.coverageRevision = coverageToken(specification);
      row.specification = specification;
      row.planSpecificationRevision = specificationToken(row.specification);
      row.leadPlan.draft = retryDraft;
    });
  }
  const reviewed = reviewWithDecisions(retry.id, 22);
  const retryTarget = handoffTarget(await loadConfig(), reviewed);
  const firstAt = "2026-12-10T09:00:00.000Z";
  const renewedAt = "2026-12-10T10:00:00.000Z";
  const tooLarge = discoveries.create(${JSON.stringify(repository)}, crypto.randomUUID(), "Large reviewed plan");
  const oversized = reviewWithDecisions(tooLarge.id, 65);
  await assert.rejects(approveHandoff(oversized, retryTarget, { kind: "headless" }, undefined, firstAt), /1 MiB request limit/u);
  assert.deepEqual(discoveries.get(tooLarge.id), oversized);
  assert.equal(discoveries.change(tooLarge.id, row => { row.title = "Still editable"; }).title, "Still editable");
  {
    using journal = new Database(${JSON.stringify(join(state, "producer-api", "submissions.sqlite"))}, { readonly: true });
    assert.equal(journal.query("SELECT id FROM submissions WHERE request_id=?").get(oversized.revision), null);
  }
  await writeFile(retryPath, "");
  await assert.rejects(approveHandoff(reviewed, retryTarget, { kind: "headless" }, undefined, firstAt), /fixture-bd/u);
  assert.deepEqual(discoveries.get(retry.id), reviewed);
  const pending = {
    requestId: retry.revision, projectId: retryTarget.id, title: reviewed.title,
    summary: retryDraft.summary,
    tasks: retryDraft.tasks.map(task => ({ ...task, checkConfigured: task.check !== undefined })),
    handoff: {
      revision: retry.revision, digest: planDigest(retryDraft), projectFingerprint: projectFingerprint(retryTarget),
      specification: { ...reviewed.specification, status: "frozen", approvalAt: renewedAt },
    },
  };
  await assert.rejects(producerExecutionClient().submitTaskGraph({ ...pending, title: "Different plan" }), /different inputs/u);
  await rm(retryPath);
  await approveHandoff(discoveries.get(retry.id), retryTarget, { kind: "headless" }, undefined, renewedAt);
  const recovered = discoveries.get(retry.id);
  assert.equal(recovered.handoff?.phase, HandoffPhase.Complete);
  assert.equal(recovered.specification?.approvalAt, renewedAt);
  assert.equal(recovered.graph?.first, handoffTaskIds("fixture", retry.revision, retryDraft).first);
  const legacyReplay = await producerExecutionClient().submitTaskGraph(pending);
  assert.equal(legacyReplay.submission?.taskIds["first"], recovered.graph?.first);
  await assert.rejects(producerExecutionClient().submitTaskGraph({
    ...pending, handoff: { ...pending.handoff, specification: { ...pending.handoff.specification, approvalAt: firstAt } },
  }), /different inputs/u);

  const original = discoveries.create(${JSON.stringify(repository)}, crypto.randomUUID(), "Indie handoff");
  const target = handoffTarget(await loadConfig(), original);
  const draft = draftSchema.parse({ summary: "Resume a retained handoff", tasks: [${JSON.stringify(task)}] });
  const digest = planDigest(draft);
  const ids = handoffTaskIds("fixture", original.revision, draft);
  const record = discoveries.change(original.id, (row) => {
    row.leadPlan.draft = draft;
    row.handoff = {
      revision: row.revision, digest, target,
      phase: HandoffPhase.Uncertain, operation: crypto.randomUUID(),
    };
  });
  store.saveIntent(record.revision, { digest, project: target.id, target, draft, ids });
  await approveHandoff(record, target, { kind: "headless" });
  const confirmed = discoveries.get(record.id);
  if (confirmed.handoff?.phase !== HandoffPhase.Complete || confirmed.graph?.first !== ids.first)
    throw new Error("Indie did not retain the original approved graph identity");
  const edited = await correctQueuedBead(confirmed, ids.first, "The fixture check passes", "Reviewed task", "1");
  if (edited.acceptance_criteria !== "The fixture check passes")
    throw new Error("The accepted amendment was not retained");
  console.log(edited.id);
} finally {
  store.close();
  discoveries.close();
}`,
    );
    const indieChild = Bun.spawn([process.execPath, handoff], { env, stdout: "pipe", stderr: "pipe" });
    const [updated, error] = await Promise.all([
      new Response(indieChild.stdout).text(),
      new Response(indieChild.stderr).text(),
    ]);
    if ((await indieChild.exited) !== 0) throw new Error(error);
    expect(records.get(updated.trim())?.["acceptance_criteria"]).toBe("The fixture check passes");
    expect(writes).toBe(4);
    await client().startScheduler({});
    const deadline = Date.now() + 4_000;
    while ((await client().getStatus({})).scheduler !== SchedulerState.RUNNING) {
      if (Date.now() >= deadline) throw new Error("Scheduler did not start");
      await Bun.sleep(25);
    }
    await client().stopScheduler({});
    const stopDeadline = Date.now() + 4_000;
    while ((await client().getStatus({})).scheduler !== SchedulerState.STOPPED) {
      if (Date.now() >= stopDeadline) throw new Error("Scheduler did not stop");
      await Bun.sleep(25);
    }
    const preview = {
      projectId,
      revision: randomUUID(),
      draftDigest: "1".repeat(64),
      scopes: [{ key: "first", owns: ["file.ts"] }],
    };
    expect((await ready()).pinnedGuidance).toBe(true);
    await expect(client().previewGuidance(preview)).rejects.toThrow();
    const settings = JSON.parse(await readFile(config, "utf8"));
    settings.runtime.projects[0].guidance = { mode: "shadow" };
    await writeFile(config, JSON.stringify(settings));
    await writeFile(join(repository, "AGENTS.md"), "Private source text");
    git(["add", "AGENTS.md"]);
    git(["commit", "-m", "New instructions"]);
    const shown = await client().previewGuidance(preview);
    expect(shown.binding).toMatchObject({ version: 1, projectId, draftDigest: preview.draftDigest });
    expect(shown.summary).toEqual(["first · AGENTS.md"]);
    expect(JSON.stringify(shown)).not.toContain("Private source text");
    expect(writes).toBe(4);
  } finally {
    if (service.exitCode === null) {
      try {
        await client().stopScheduler({});
      } catch {}
      service.kill("SIGTERM");
      await service.exited;
    }
    beads.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
}, 25_000);
