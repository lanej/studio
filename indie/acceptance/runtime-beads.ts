import assert from "node:assert/strict";
import { Command } from "commander";
import { join } from "node:path";
import { z } from "zod";
import { withBeadsHttp } from "./beads-http-fixture.ts";
import { checkRuntimeStatus } from "./runtime-status.ts";
import { ExecutionBeads, heartbeat, verifyHeartbeatAuthority } from "../execution/beads.ts";
import {
  AmendmentBeads,
  amendmentBeads,
  correctQueuedBead,
  leadClarifications,
  openAmendment,
} from "../execution/amendment.ts";
import { recordDecision } from "../execution/decisions.ts";
import { approvedHandoffTask } from "../execution/publication-graph.ts";
import { Discoveries } from "../discovery/store.ts";
import { HandoffPhase } from "../discovery/model.ts";
import { StudioProfile, configSchema, exampleConfig } from "../config.ts";
import { profileDigest } from "../execution/profile.ts";
import {
  ExecutionStore,
  executionSchema,
  ExecutionPhase,
  VerificationPhase,
} from "../execution/store.ts";
import { reconcileAttempt, retainClaim } from "../execution/recovery.ts";
import { fixtureProducerApi, loadProducerSupervisor } from "./producer-source.ts";
import { requireProducer } from "../integrations/producer.ts";
import { writeFile } from "node:fs/promises";
import { draftSchema, planDigest } from "../planning/plan.ts";
import { beadSchema, owner } from "../tasks/service-contracts.ts";
import { randomUUID } from "node:crypto";
import { specRecord } from "../socrates/spec.ts";
import { run, processStart } from "../process.ts";
import { safeGit } from "../execution/git.ts";
import { gitState } from "../execution/verification-checks.ts";
import type { RuntimeProject } from "../execution/target.ts";
import type { NativeBeads } from "./beads-fixture.ts";
import { fileURLToPath } from "node:url";

async function checkVerificationDeadline(
  fixture: NativeBeads,
  project: RuntimeProject,
): Promise<void> {
  const id = randomUUID();
  const token = randomUUID();
  const created = await fixture.command([
    "create",
    "--title",
    "Check the verifier deadline",
    "--type",
    "task",
    "--json",
  ]);
  assert.equal(created.code, 0, created.stderr);
  const beadId = z.object({ id: z.string() }).parse(JSON.parse(created.stdout)).id;
  const service = new ExecutionBeads(project.source);
  await service.claim(await service.get(beadId), id);
  const bead = await service.bind(await service.get(beadId), id);
  const repo = join(fixture.directory, "deadline-repository");
  const checkout = join(fixture.directory, "deadline-worktree");
  await run("git", ["init", "--initial-branch=main", repo], { cwd: fixture.directory });
  const git = (args: string[]) =>
    run(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd: repo },
    );
  await git(["commit", "--quiet", "--allow-empty", "-m", "Deadline fixture"]);
  await git(["worktree", "add", "-b", "deadline", checkout]);
  const before = await gitState(checkout, "deadline", (args, env) =>
    safeGit(
      repo,
      checkout,
      args,
      env?.["GIT_INDEX_FILE"] === undefined ? {} : { indexFile: env["GIT_INDEX_FILE"] },
    ),
  );
  const state = join(fixture.directory, "deadline-state");
  const store = new ExecutionStore(state);
  try {
    store.enroll({ ...project, root: repo, verificationTimeoutMs: 1_000 });
    const check = [process.execPath, "-e", "await Bun.sleep(10_000)"];
    store.saveAttempt(
      executionSchema.parse({
        id,
        project: project.id,
        bead,
        revision: bead.revision,
        launchToken: token,
        phase: ExecutionPhase.Running,
        pid: process.pid,
        started: await processStart(process.pid),
        checkout: {
          primary: repo,
          root: repo,
          path: checkout,
          task_id: id,
          owner_id: id,
          agent: "codex",
          branch: "deadline",
          created_at: new Date().toISOString(),
          base_ref: "main",
        },
        check,
        verification: { summary: "Deadline fixture", check, ...before, exitCode: null, output: "" },
        verifier: { phase: VerificationPhase.Launching },
        message: "Admitted deadline fixture",
      }),
    );
    const cli = fileURLToPath(new URL("../scripts/indie", import.meta.url));
    await assert.rejects(
      run(cli, ["runtime", "verify", id, "--token", token], {
        cwd: checkout,
        env: { ...process.env, STUDIO_STATE_DIR: state },
        timeout: 15_000,
      }),
      /exceeded its 1000 ms timeout/u,
    );
    const completed = store.attempt(id);
    assert.equal(completed.verifier?.phase, VerificationPhase.Complete);
    assert.equal(completed.verification?.exitCode, -1);
    assert.match(completed.verification.reason ?? "", /exceeded its 1000 ms timeout/u);
    assert.equal((await service.get(beadId)).status, "in_progress");
  } finally {
    store.close();
  }
}

const program = new Command().requiredOption("--bd <path>").requiredOption("--dolt <path>");
program.parse();
const options = program.opts<{ bd: string; dolt: string }>();
await withBeadsHttp(options.bd, options.dolt, async (fixture, source) => {
  const context = await fixture.command(["context", "--json"]);
  assert.equal(context.code, 0, context.stderr);
  const service = new ExecutionBeads(source);
  const prefix = await service.prefix();
  const graph = randomUUID();
  const root = `${prefix}-${graph.replaceAll("-", "")}`;
  const draft = draftSchema.parse({
    summary: "Approved fixture graph",
    pullRequestMerge: "manual",
    tasks: [
      {
        key: "first",
        title: "First",
        description: "Produce a prerequisite",
        acceptance: "Result retained",
        owns: ["first.txt"],
      },
      {
        key: "second",
        title: "Second",
        description: "Consume first",
        acceptance: "Reads prerequisite",
        blockedBy: ["first"],
        owns: ["second.txt"],
      },
      {
        key: "held",
        title: "Held",
        description: "Wait",
        acceptance: "Not dispatched",
        hold: true,
        owns: ["held.txt"],
      },
    ],
  });
  const ids = {
    root,
    first: `${root}.first`,
    second: `${root}.second`,
    held: `${root}.held`,
  };
  await service.createGraph(graph, planDigest(draft), "Runtime fixture", draft, ids);
  await service.createGraph(graph, planDigest(draft), "Runtime fixture", draft, ids);
  assert.equal((await service.get(ids.second)).metadata["studio.pullRequestMerge"], "manual");
  const replay = () => service.createGraph(graph, planDigest(draft), "Runtime fixture", draft, ids);
  let mutation = await fixture.command([
    "update",
    ids.first,
    "--description",
    "Changed after approval",
  ]);
  assert.equal(mutation.code, 0, mutation.stderr);
  await assert.rejects(replay, /reviewed brief/u);
  mutation = await fixture.command([
    "update",
    ids.first,
    "--description",
    "Produce a prerequisite",
  ]);
  assert.equal(mutation.code, 0, mutation.stderr);
  mutation = await fixture.command(["dep", "remove", ids.second, ids.first]);
  assert.equal(mutation.code, 0, mutation.stderr);
  await assert.rejects(replay, /dependency edges/u);
  mutation = await fixture.command(["dep", "add", ids.second, ids.first]);
  assert.equal(mutation.code, 0, mutation.stderr);
  await replay();
  assert.equal((await service.get(ids.held)).status, "deferred");
  const interactiveCreated = await fixture.command([
    "create",
    "--title",
    "Interactive PR child",
    "--type",
    "task",
    "--priority",
    "0",
    "--metadata",
    JSON.stringify({
      "pi.plan": "interactive-approval",
      "pi.plan_parent": root,
      "pi.plan_key": "interactive",
      "pi.plan_task": {
        key: "interactive",
        title: "Interactive PR child",
        description: "Use the interactive lead",
        acceptance: "PR published",
        delivery: "pull-request",
      },
    }),
    "--json",
  ]);
  assert.equal(interactiveCreated.code, 0, interactiveCreated.stderr);
  const interactiveId = z
    .object({ id: z.string() })
    .parse(JSON.parse(interactiveCreated.stdout)).id;
  const untouchedInteractive = await service.get(interactiveId);
  const firstAttempt = randomUUID();
  const first = await service.claimNext(firstAttempt);
  assert.equal(first?.id, ids.first);
  assert.equal(
    await service.claimNext(randomUUID()),
    undefined,
    "Dependencies, holds, and container must not enter ready admission",
  );
  const raced = await fixture.command([
    "create",
    "--title",
    "Ready race",
    "--type",
    "task",
    "--json",
  ]);
  assert.equal(raced.code, 0, raced.stderr);
  const racedId = z.object({ id: z.string() }).parse(JSON.parse(raced.stdout)).id;
  const ready = await fixture.command(["ready", "--json"]);
  assert.equal(ready.code, 0, ready.stderr);
  assert(
    z
      .array(z.looseObject({ id: z.string() }))
      .parse(JSON.parse(ready.stdout))
      .some((row) => row.id === racedId),
  );
  const defer = await fixture.command(["update", racedId, "--status", "deferred"]);
  assert.equal(defer.code, 0, defer.stderr);
  assert.equal(
    await service.claimNext(randomUUID()),
    undefined,
    "Atomic admission must re-evaluate readiness after a stale ready read",
  );
  const bound = await service.bind(beadSchema.parse(first), firstAttempt);
  const project = {
    id: source.projectId,
    root: fixture.workspace,
    source,
    profileDigest: profileDigest(configSchema.parse(exampleConfig)),
    base: "main",
    merge: false,
    verificationReadPaths: [],
    beadsWorkspace: fixture.workspace,
    beadsExecutable: options.bd,
    beadsDatabase: "studio_native",
  };
  // The fixture uses its own unique database; take the authoritative CLI context rather than a user database.
  const identity = z
    .looseObject({
      database: z.string().optional(),
      dolt_database: z.string().optional(),
    })
    .parse(JSON.parse(context.stdout));
  project.beadsDatabase = identity.database ?? identity.dolt_database ?? "studio_native";
  const caller = process.cwd();
  process.chdir(fixture.directory);
  try {
    await verifyHeartbeatAuthority(project);
    await heartbeat(project, firstAttempt, bound.id);
  } finally {
    process.chdir(caller);
  }
  const configFile = join(fixture.directory, "reconcile-config.json");
  await writeFile(configFile, JSON.stringify(exampleConfig));
  const previousConfig = process.env["STUDIO_CONFIG"];
  process.env["STUDIO_CONFIG"] = configFile;
  const store = new ExecutionStore(join(fixture.directory, "claim-state"));
  try {
    store.enroll(project);
    store.saveAttempt(
      executionSchema.parse({
        id: firstAttempt,
        project: project.id,
        profileDigest: project.profileDigest,
        phase: ExecutionPhase.Uncertain,
        bead: bound,
        message: "Lost claim receipt; ownership lookup found the bead",
      }),
    );
    await reconcileAttempt(store, project, firstAttempt);
    const recovered = store.attempt(firstAttempt);
    assert.equal(recovered.phase, ExecutionPhase.Queued);
    assert.equal(recovered.revision, bound.revision);
    assert(recovered.worker !== undefined && recovered.controller !== undefined);
    await heartbeat(project, firstAttempt, bound.id);

    // Close the task after the supervisor selects it but before the real CLI renews it.
    let lateRenewal: Promise<void> | undefined;
    const producer = await loadProducerSupervisor();
    await producer.maintainAttempt(store, project, firstAttempt, {
      reconcile: reconcileAttempt,
      heartbeat: async (...args) => {
        await service.finishAccepted(bound, firstAttempt, "Verified fixture result");
        store.change(firstAttempt, (row) => {
          row.phase = ExecutionPhase.Complete;
        });
        lateRenewal = heartbeat(...args);
        await lateRenewal;
      },
    });
    assert(lateRenewal !== undefined);
    await assert.rejects(lateRenewal, /closed/u);
    assert.equal(store.attempt(firstAttempt).phase, ExecutionPhase.Complete);
  } finally {
    store.close();
    if (previousConfig === undefined) {
      delete process.env["STUDIO_CONFIG"];
    } else {
      process.env["STUDIO_CONFIG"] = previousConfig;
    }
  }

  await assert.rejects(
    () =>
      heartbeat({ ...project, source: { ...source, reviewOnly: true } }, firstAttempt, bound.id),
    /review-only/u,
  );
  await assert.rejects(heartbeat(project, randomUUID(), bound.id), /claimed by/u);
  const secondAttempt = randomUUID();
  const next = await service.claimNext(secondAttempt);
  assert.equal(next?.id, ids.second);
  await service.bind(beadSchema.parse(next), secondAttempt);
  const externalClosure = await fixture.command(["close", ids.second], owner(secondAttempt));
  assert.equal(externalClosure.code, 0, externalClosure.stderr);
  await assert.rejects(heartbeat(project, secondAttempt, ids.second), /closed/u);
  const release = await fixture.command(["update", ids.held, "--status", "open"]);
  assert.equal(release.code, 0, release.stderr);
  assert.equal(
    (await service.claimNext(randomUUID()))?.id,
    ids.held,
    "Releasing a native hold makes approved queue work eligible without another lead approval",
  );
  assert.deepEqual(
    await service.get(interactiveId),
    untouchedInteractive,
    "The higher-priority interactive child remains unclaimed while unattended ready work progresses",
  );
  // Reconcile a claim left by an older broad dispatcher without binding or allocating it.
  const badAttempt = randomUUID();
  await service.claim(untouchedInteractive, badAttempt);
  const oldClaim = await service.get(interactiveId);
  const blockedStore = new ExecutionStore(join(fixture.directory, "interactive-claim-state"));
  try {
    blockedStore.saveAttempt(
      executionSchema.parse({
        id: badAttempt,
        project: source.projectId,
        profile: StudioProfile.Personal,
        phase: ExecutionPhase.Claiming,
        message: "Old broad claim",
      }),
    );
    await retainClaim(blockedStore, service, badAttempt, oldClaim);
    assert.equal(blockedStore.attempt(badAttempt).phase, ExecutionPhase.Parked);
    assert.equal(blockedStore.attempt(badAttempt).checkout, undefined);
    assert.equal(blockedStore.attempt(badAttempt).launchToken, undefined);
    assert.deepEqual(
      await service.get(interactiveId),
      oldClaim,
      "Retaining an old interactive claim cannot rewrite its authority",
    );
  } finally {
    blockedStore.close();
  }
  await checkRuntimeStatus(fixture, source);
  const amendmentGraph = randomUUID();
  const amendmentRoot = `${prefix}-${amendmentGraph.replaceAll("-", "")}`;
  const amendmentIds = {
    root: amendmentRoot,
    first: `${amendmentRoot}.first`,
    second: `${amendmentRoot}.second`,
    held: `${amendmentRoot}.race`,
    source: `${amendmentRoot}.source`,
    manual: `${amendmentRoot}.manual`,
  };
  const amendmentDraft = draftSchema.parse({
    ...draft,
    tasks: [
      ...draft.tasks.map((task) => {
        if (task.key === "held") {
          return { ...task, hold: false };
        }

        if (task.key === "second") {
          return { ...task, blockedBy: ["first", "source"] };
        }

        return task;
      }),
      {
        key: "source",
        title: "Second prerequisite",
        description: "Check callback evidence",
        acceptance: "Records the callback",
      },
      {
        key: "manual",
        title: "Lead correction",
        description: "Verify CSV output",
        acceptance: "Validate the output",
      },
    ],
  });
  const intent = {
    id: amendmentGraph,
    project: source.projectId,
    target: project,
    draft: amendmentDraft,
    digest: planDigest(amendmentDraft),
    ids: amendmentIds,
  };
  const specification = specRecord.parse({
    status: "frozen",
    version: 2,
    acceptedRevision: amendmentGraph,
    approvalAt: "2026-11-28T00:00:00Z",
    draft: {
      objective: "Report completed imports",
      scope: ["CSV validation"],
      requirements: [
        { id: "R1", outcome: "Report verified completion", acceptance: "The callback is recorded" },
      ],
      decisions: [],
      blockingQuestions: [],
    },
  });
  await service.createGraph(
    amendmentGraph,
    intent.digest,
    "Amendment fixture",
    amendmentDraft,
    amendmentIds,
    false,
    undefined,
    specification,
    root,
  );
  const specBead = await service.get(amendmentRoot);
  assert.match(specBead.description, /^Morris v2 · frozen$/mu);
  assert.match(specBead.description, /Report verified completion/u);
  assert.deepEqual(specBead.metadata["studio.specification"], specification);
  assert.equal(specBead.metadata["studio.revises"], root);
  const historicalDescription = specBead.description.replace(
    "Morris v2 · frozen",
    "Socrates v2 · frozen",
  );
  const renamed = await fixture.command([
    "update",
    amendmentRoot,
    "--description",
    historicalDescription,
  ]);
  assert.equal(renamed.code, 0, renamed.stderr);
  await service.createGraph(
    amendmentGraph,
    intent.digest,
    "Amendment fixture",
    amendmentDraft,
    amendmentIds,
    false,
    undefined,
    specification,
    root,
  );
  assert.equal((await service.get(amendmentRoot)).description, historicalDescription);
  const queued = await service.get(amendmentIds.second);
  const directory = join(fixture.directory, "amendment-state");
  const amendmentState = new ExecutionStore(directory);
  const discoveries = new Discoveries(directory);
  const previousState = process.env["STUDIO_STATE_DIR"];
  const previousSocket = process.env["STUDIO_PRODUCER_SOCKET"];
  const amendmentConfig = join(fixture.directory, "amendment-config.json");
  const configuredProject = Object.fromEntries(
    Object.entries(project).filter(([key]) => key !== "id" && key !== "profileDigest"),
  );
  await writeFile(
    amendmentConfig,
    JSON.stringify({
      ...exampleConfig,
      runtime: { ...exampleConfig.runtime, enabled: true, projects: [configuredProject] },
    }),
  );
  process.env["STUDIO_STATE_DIR"] = directory;
  process.env["STUDIO_CONFIG"] = amendmentConfig;
  try {
    await using api = await fixtureProducerApi(await requireProducer(), process.env);
    process.env["STUDIO_PRODUCER_SOCKET"] = api.socket;
    amendmentState.enroll(project);
    const worker = randomUUID();
    await service.claim(await service.get(amendmentIds.first), worker);
    const prerequisite = await service.get(amendmentIds.first);
    amendmentState.saveAttempt(
      executionSchema.parse({
        id: worker,
        project: project.id,
        phase: ExecutionPhase.Running,
        bead: prerequisite,
        revision: prerequisite.revision,
        launchToken: randomUUID(),
        message: "Runtime worker found new evidence",
      }),
    );
    recordDecision(
      amendmentState,
      worker,
      "Apply reports acceptance before completion. Should reporting wait for completion?",
    );
    const discovery = discoveries.create(project.root, randomUUID(), "Amendment example");
    const handoff = discoveries.change(discovery.id, (row) => {
      row.revision = amendmentGraph;
      row.approved = intent.digest;
      row.leadPlan.draft = amendmentDraft;
      row.handoff = {
        operation: randomUUID(),
        phase: HandoffPhase.Complete,
        target: project,
        revision: amendmentGraph,
        digest: intent.digest,
      };
      row.graph = amendmentIds;
    });
    assert.deepEqual(await amendmentBeads(handoff), [
      { id: queued.id, title: queued.title, held: false },
    ]);
    await assert.rejects(openAmendment(handoff, amendmentIds.held), /direct prerequisite/u);
    const corrected = await correctQueuedBead(
      handoff,
      amendmentIds.manual,
      "Verify the scoped CSV output",
      "The accepted brief covers CSV only",
    );
    assert.equal(corrected.status, "open");
    assert.equal(corrected.acceptance_criteria, "Validate the output");
    assert.deepEqual(leadClarifications(corrected), [
      {
        text: "Verify the scoped CSV output",
        evidence: "The accepted brief covers CSV only",
      },
    ]);
    approvedHandoffTask(amendmentState, project, corrected, intent);
    const repeated = await correctQueuedBead(
      discoveries.get(discovery.id),
      corrected.id,
      "Verify the scoped CSV output",
      "Already applied",
    );
    assert.equal(repeated.revision, corrected.revision);
    await assert.rejects(
      correctQueuedBead(
        handoff,
        corrected.id,
        "Verify only completed CSV rows",
        "Approved replacement",
        "stale-version",
      ),
      /changed after review/u,
    );
    const replacement = await correctQueuedBead(
      handoff,
      corrected.id,
      "Verify only completed CSV rows",
      "Approved replacement",
      corrected.revision,
    );
    assert.equal(replacement.acceptance_criteria, "Verify only completed CSV rows");
    approvedHandoffTask(amendmentState, project, replacement, intent);
    await assert.rejects(
      correctQueuedBead(handoff, prerequisite.id, "A replacement acceptance criterion", "Claimed"),
      /active assignment|live|retained|owned|unclaimed/u,
    );
    const otherWorker = randomUUID();
    await service.claim(await service.get(amendmentIds.source), otherWorker);
    const otherPrerequisite = await service.get(amendmentIds.source);
    amendmentState.saveAttempt(
      executionSchema.parse({
        id: otherWorker,
        project: project.id,
        phase: ExecutionPhase.Running,
        bead: otherPrerequisite,
        revision: otherPrerequisite.revision,
        launchToken: randomUUID(),
        message: "Second worker found different evidence",
      }),
    );
    recordDecision(amendmentState, otherWorker, "Should reporting verify the callback signature?");
    const dismissed = await openAmendment(handoff, queued.id, (decisions) => {
      assert.equal(decisions.length, 2);
      return Promise.resolve(undefined);
    });
    assert.equal(dismissed, undefined);
    assert.equal((await service.get(queued.id)).revision, queued.revision);
    const opened = await openAmendment(handoff, queued.id, (decisions) =>
      Promise.resolve(decisions.find((decision) => decision.binding.bead === prerequisite.id)?.id),
    );
    assert(opened);
    assert.equal(opened.attemptId, worker);
    const held = opened.bead;
    assert.equal(held.status, "deferred");
    assert.deepEqual(await amendmentBeads(handoff), [
      { id: queued.id, title: queued.title, held: true },
    ]);
    assert.equal(held.acceptance_criteria, queued.acceptance_criteria);
    assert.equal((await openAmendment(handoff, queued.id))?.bead.revision, held.revision);
    await assert.rejects(service.claim(held, randomUUID()));
    const evidence = { attempt: worker, request: opened.decision.id };
    const approval = {
      id: randomUUID(),
      bead: queued.id,
      ...evidence,
      previous: queued.acceptance_criteria,
      acceptance: "Consumes the verified prerequisite output",
    };
    const revised = await opened.service.release(held, approval);
    assert.deepEqual(await amendmentBeads(handoff), []);
    assert.equal(revised.status, "open");
    assert.equal(revised.acceptance_criteria, approval.acceptance);
    assert.deepEqual(revised.metadata["studio.task"], queued.metadata["studio.task"]);
    assert.deepEqual(revised.metadata["studio.approval"], queued.metadata["studio.approval"]);
    assert.throws(
      () => approvedHandoffTask(amendmentState, project, revised, intent),
      /differs from its approved task graph/u,
    );
    discoveries.change(discovery.id, (row) => {
      row.acceptanceAmendments = [...(row.acceptanceAmendments ?? []), approval];
    });
    approvedHandoffTask(amendmentState, project, revised, intent);
    assert.throws(
      () =>
        approvedHandoffTask(
          amendmentState,
          project,
          { ...revised, acceptance_criteria: queued.acceptance_criteria },
          intent,
        ),
      /differs from its approved task graph/u,
    );
    assert.throws(
      () =>
        approvedHandoffTask(
          amendmentState,
          project,
          { ...revised, acceptance_criteria: "Unreviewed" },
          intent,
        ),
      /differs from its approved task graph/u,
    );
    await assert.rejects(opened.service.release(held, approval), /changed|claimed/u);
    const readyToRace = await service.get(amendmentIds.held);
    const amendments = new AmendmentBeads(source);
    const race = await Promise.allSettled([
      amendments.hold(readyToRace, evidence),
      service.claim(readyToRace, randomUUID()),
    ]);
    assert.equal(race.filter(({ status }) => status === "fulfilled").length, 1);
    assert.equal(
      (await service.get(readyToRace.id)).status,
      race[0].status === "fulfilled" ? "deferred" : "in_progress",
    );
  } finally {
    discoveries.close();
    amendmentState.close();
    if (previousState === undefined) {
      delete process.env["STUDIO_STATE_DIR"];
    } else {
      process.env["STUDIO_STATE_DIR"] = previousState;
    }

    if (previousSocket === undefined) {
      delete process.env["STUDIO_PRODUCER_SOCKET"];
    } else {
      process.env["STUDIO_PRODUCER_SOCKET"] = previousSocket;
    }

    if (previousConfig === undefined) {
      delete process.env["STUDIO_CONFIG"];
    } else {
      process.env["STUDIO_CONFIG"] = previousConfig;
    }
  }
  await checkVerificationDeadline(fixture, project);
  console.log(
    `Native Beads graph, amendment, atomic admission, heartbeat, completion, and verifier deadline passed (${join(fixture.workspace, ".beads")}).`,
  );
});
