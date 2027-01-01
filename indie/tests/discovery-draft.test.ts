import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  createWriteTool,
  createEditTool,
  DefaultResourceLoader,
  ExtensionRunner,
  initTheme,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { ProcessTerminal, TuiAltScreen } from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { theme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { existsSync } from "node:fs";
import { registerProjectPolicy } from "../execution/policy.ts";
import { registerDiscovery } from "../discovery/extension.ts";
import { HandoffPhase, LocalTaskStatus } from "../discovery/model.ts";
import { handoffDraft } from "../discovery/plan.ts";
import { Discoveries } from "../discovery/store.ts";
import { exampleConfig, ModelCapability, ReasoningLevel, runtimeProjectSchema } from "../config.ts";
import { randomUUID } from "node:crypto";
import {
  registerPlanningDocuments,
  getPlanningDocuments,
  revisionFor,
} from "../planning/documents.ts";
import { DocumentKind } from "../planning/model.ts";
import { SpecStatus } from "../socrates/spec.ts";
import { draftSchema, planDigest } from "../planning/plan.ts";
import { fixtureProducerSocket } from "./fixtures/producer-socket.ts";
import { projectFingerprint } from "../integrations/producer-api.ts";
import { readySpecification } from "./fixtures/socrates.ts";
import {
  coverageFresh,
  coverageProperties,
  coverageToken,
  draftCoverage,
  specificationToken,
} from "../socrates/assessment.ts";

async function discoveryFixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "studio-conversation-plan-"));
  const state = join(directory, "state");
  const project = join(directory, "project");
  const other = join(directory, "other");
  const previousState = process.env["STUDIO_STATE_DIR"];
  const previousConfig = process.env["STUDIO_CONFIG"];
  const previousPath = process.env["PATH"];
  const store = new Discoveries(state);
  const authorities: ReturnType<typeof registerPlanningDocuments>[] = [];
  t.after(async () => {
    for (const authority of authorities) {
      authority.dispose();
    }
    if (previousState === undefined) {
      delete process.env["STUDIO_STATE_DIR"];
    } else {
      process.env["STUDIO_STATE_DIR"] = previousState;
    }

    if (previousConfig === undefined) {
      delete process.env["STUDIO_CONFIG"];
    } else {
      process.env["STUDIO_CONFIG"] = previousConfig;
    }

    if (previousPath === undefined) {
      delete process.env["PATH"];
    } else {
      process.env["PATH"] = previousPath;
    }

    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  await mkdir(project);
  await mkdir(other);
  await writeFile(join(directory, "producer"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
  process.env["PATH"] = [directory, previousPath ?? ""].join(delimiter);
  process.env["STUDIO_STATE_DIR"] = state;
  const agentDir = join(directory, "agent");
  const authority = randomUUID();
  const target = runtimeProjectSchema.parse({
    root: project,
    source: { url: "http://127.0.0.1:9", projectId: authority },
    base: "main",
    beadsWorkspace: project,
    beadsDatabase: "fixture",
  });
  const config = join(directory, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      runtime: { enabled: true, projects: [target] },
      profile: exampleConfig.profile,
      integrations: {
        worktrees: {
          enabled: true,
          executable: join(directory, "unavailable"),
        },
      },
    }),
  );
  process.env["STUDIO_CONFIG"] = config;
  const openLead = () =>
    discoveryLead(project, agentDir, (authority) => authorities.push(authority));

  return {
    state,
    config,
    project,
    other,
    authority,
    target,
    store,
    openLead,
    ...(await openLead()),
  };
}

async function discoveryLead(
  project: string,
  agentDir: string,
  ownAuthority: (authority: ReturnType<typeof registerPlanningDocuments>) => void,
) {
  let api: ExtensionAPI | undefined;
  const session = SessionManager.inMemory(project);
  let discovery: ReturnType<typeof registerDiscovery> | undefined;
  const loader = new DefaultResourceLoader({
    cwd: project,
    agentDir,
    settingsManager: SettingsManager.inMemory(),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      (pi) => {
        ownAuthority(registerPlanningDocuments(pi));
        api = pi;
        const selected = registerDiscovery(pi);
        discovery = selected;
        registerProjectPolicy(pi, (ctx) => selected.runtimeHandoff(ctx)?.target);
      },
    ],
  });
  await loader.reload();
  const { errors, extensions, runtime } = loader.getExtensions();
  assert.deepEqual(errors, []);
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const runner = new ExtensionRunner(
    extensions,
    runtime,
    project,
    session,
    new ModelRegistry(modelRuntime),
  );
  runtime.appendEntry = (type, data) => {
    session.appendCustomEntry(type, data);
  };
  runtime.getThinkingLevel = () => "off";
  const send = async (text: string) => {
    const message = {
      role: "user" as const,
      content: [{ type: "text" as const, text }],
      timestamp: Date.now(),
    };
    await runner.emit({ type: "message_start", message });
    return message;
  };
  const ctx = runner.createCommandContext();
  assert.ok(discovery !== undefined);
  const prompt = async () => {
    const result = await runner.emitBeforeAgentStart(
      { messageType: "user", prompt: "Work in this checkout." },
      { forceSystemPrompt: "Native Pi coding tools", cwd: project },
    );
    return result.systemPromptOptions.forceSystemPrompt ?? "";
  };
  const toolContext = runner.createToolContext("draft", undefined);
  assert(api !== undefined);
  const documentHost = getPlanningDocuments(api);
  assert(documentHost !== undefined);
  const tool = runner.getToolDefinition("draft_plan");
  assert.ok(tool !== undefined);
  assert.match(JSON.stringify(tool.parameters), /concise Markdown/u);
  const draft = draftSchema.parse({
    summary: "Prepare the requested change",
    tasks: [
      {
        key: "change",
        title: "Implement the change",
        description: "A bounded change",
        acceptance: "Native acceptance passes",
        assignment: {
          capability: ModelCapability.Standard,
          reasoning: ReasoningLevel.Off,
        },
      },
    ],
  });
  const expectedRevision = (kind: DocumentKind, context = toolContext) => {
    assert.ok(api !== undefined);
    const document = getPlanningDocuments(api)
      ?.capture(context)
      .find((item) => item.ref.kind === kind);
    return !document ? {} : { expectedRevision: document.revision };
  };
  const save = async (proposal = draft, context = toolContext) => {
    await runner.emitContext([]);

    return tool.execute(
      "draft",
      { ...proposal, ...expectedRevision(DocumentKind.Plan, context) },
      undefined,
      undefined,
      context,
    );
  };
  const specTool = runner.getToolDefinition("draft_specification");
  assert.ok(specTool !== undefined);
  const assess = async (specificationDraft: unknown) => {
    await runner.emitContext([]);

    return specTool.execute(
      "spec",
      typeof specificationDraft === "object" && specificationDraft !== null
        ? {
            ...specificationDraft,
            ...expectedRevision(DocumentKind.Specification),
          }
        : specificationDraft,
      undefined,
      undefined,
      toolContext,
    );
  };
  const firstTask = draft.tasks[0];
  assert.ok(firstTask !== undefined);

  const approve = runner.getCommand("plan-approve");
  assert.ok(approve !== undefined);
  const review = { openings: 0 };
  const reviewUI = {
    ...ctx.ui,
    get custom() {
      review.openings++;
      return ctx.ui.custom.bind(ctx.ui);
    },
  };

  return {
    discovery,
    ctx,
    runner,
    runtime,
    session,
    prompt,
    toolContext,
    send,
    save,
    firstTask,
    draft,
    approve,
    review,
    assess,
    expectedRevision,
    documentHost,
    reviewUI,
  };
}

await test("incremental plan edits preserve untouched work and reject stale or invalid batches", async (t) => {
  const {
    project,
    store,
    runner,
    toolContext,
    draft,
    firstTask,
    save,
    expectedRevision,
    documentHost,
  } = await discoveryFixture(t);
  const dependent = { ...firstTask, key: "verify", blockedBy: [firstTask.key] };
  const independent = { ...firstTask, key: "publish" };
  await save({ ...draft, tasks: [firstTask, dependent, independent] });
  const record = store.list(project)[0];
  assert(record !== undefined);
  store.change(record.id, (row) => {
    row.localProgress = {
      change: LocalTaskStatus.Done,
      verify: LocalTaskStatus.Done,
      publish: LocalTaskStatus.Done,
    };
  });
  const tool = runner.getToolDefinition("update_plan");
  assert(tool !== undefined);
  const base = expectedRevision(DocumentKind.Plan);
  const call = async (operations: unknown[], revision = base) => {
    await runner.emitContext([]);
    return tool.execute("update", { ...revision, operations }, undefined, undefined, toolContext);
  };
  const amend = {
    op: "amend",
    key: firstTask.key,
    changes: { acceptance: "Check the final output" },
  };
  await assert.rejects(call([amend, { op: "remove", key: firstTask.key }]), /Unknown blocker/u);
  assert.equal(store.get(record.id).leadPlan.draft?.tasks[0]?.acceptance, firstTask.acceptance);

  const added = { ...firstTask, key: "report", blockedBy: ["verify"] };
  const reply = await call([
    amend,
    { op: "add", task: added, after: "verify" },
    { op: "move", key: "publish", after: null },
  ]);
  const current = store.get(record.id);
  assert.deepEqual(current.leadPlan.draft?.tasks, [
    independent,
    { ...firstTask, acceptance: "Check the final output" },
    dependent,
    added,
  ]);
  assert.deepEqual(current.localProgress, { publish: LocalTaskStatus.Done });
  const receipt = reply.content.find((item) => item.type === "text");
  assert(receipt !== undefined);
  assert.deepEqual(JSON.parse(receipt.text), {
    revision: expectedRevision(DocumentKind.Plan).expectedRevision,
    taskKeys: ["change", "report", "publish"],
  });
  await assert.rejects(call([{ op: "remove", key: "report" }]), /document changed/u);
  assert.deepEqual(store.get(record.id), current);
  const plan = documentHost.capture(toolContext).find(({ ref }) => ref.kind === DocumentKind.Plan);
  assert(plan !== undefined);
  let acceptedRevision = "";
  const committed = documentHost.committed.bind(documentHost);
  documentHost.committed = (kind, ctx, saved) => {
    acceptedRevision = revisionFor(plan.ref, store.get(record.id));
    store.change(record.id, (row) => {
      const task = row.leadPlan.draft?.tasks.find(({ key }) => key === "publish");
      assert(task !== undefined);
      task.acceptance = "Verify the operator's intervening edit";
    });
    return committed(kind, ctx, saved);
  };
  const remove = await call([{ op: "remove", key: "report" }], { expectedRevision: plan.revision });
  assert.deepEqual(
    store.get(record.id).leadPlan.draft?.tasks.map(({ key }) => key),
    ["publish", "change", "verify"],
  );
  const removalReceipt = remove.content.find((item) => item.type === "text");
  assert(removalReceipt !== undefined);
  assert.deepEqual(JSON.parse(removalReceipt.text), {
    revision: acceptedRevision,
    taskKeys: ["report"],
  });
  assert.notEqual(expectedRevision(DocumentKind.Plan).expectedRevision, acceptedRevision);
});

await test("the approving lead supervises its selected Producer goal while runtime is enabled", async (t) => {
  const {
    project,
    config,
    target,
    ctx,
    session,
    store,
    save,
    draft,
    firstTask,
    prompt,
    runner,
    runtime,
  } = await discoveryFixture(t);
  await save(draft);
  assert.match(await prompt(), /requested code changes directly/u);
  const record = store.list(project)[0];
  assert.ok(record);
  store.change(record.id, (row) => {
    const digest = planDigest(draft);
    row.handoff = {
      operation: randomUUID(),
      revision: row.revision,
      digest,
      phase: HandoffPhase.Complete,
      target: { ...target, id: target.source.projectId },
      supervision: { session: session.getSessionId(), dispatched: [], received: [] },
    };
    row.approved = digest;
    row.graph = { root: "work", [firstTask.key]: "work-change" };
  });
  const write = () =>
    runner.emitToolCall({
      type: "tool_call",
      toolCallId: "direct-write",
      toolName: "write",
      input: { path: "example.txt", content: "out of scope" },
    });
  const supervisionPrompt = await prompt();
  assert.match(supervisionPrompt, /Studio is supervising the approved handoff/u);
  assert.match(supervisionPrompt, /Prior discovery dialogue is excluded/u);
  assert.match(supervisionPrompt, /recover_morris_work/u);
  assert.equal((await write())?.block, true);

  const settings = await readFile(config, "utf8");
  await writeFile(config, JSON.stringify({ runtime: { enabled: false } }));
  assert.match(await prompt(), /requested code changes directly/u);
  assert.equal((await write())?.block, undefined);
  await writeFile(config, settings);
  assert.match(await prompt(), /Studio is supervising/u);

  const previousDispatch = randomUUID();
  store.change(record.id, (row) => {
    const ownership = row.handoff?.supervision;
    assert.ok(ownership);
    ownership.dispatched.push("approved");
    ownership.dispatch = { id: previousDispatch, retryAt: 0 };
  });
  const { promise: retried, resolve } =
    Promise.withResolvers<Parameters<typeof runtime.sendMessage>[0]>();
  runtime.sendMessage = (message) => {
    resolve(message);
  };
  runner.setUIContext({ ...ctx.ui });
  t.after(async () => {
    await runner.emit({ type: "session_shutdown", reason: "quit" });
  });
  const refresh = () =>
    runner.emit({
      type: "session_tree",
      oldLeafId: session.getLeafId(),
      newLeafId: session.getLeafId(),
    });
  await refresh();
  const notice = await Promise.race([
    retried,
    Bun.sleep(1000).then(() => assert.fail("Supervision did not retry")),
  ]);
  const ownership = store.get(record.id).handoff?.supervision;
  assert.ok(ownership?.dispatch);
  assert.notEqual(ownership.dispatch.id, previousDispatch);
  assert.deepEqual(ownership.dispatched, ["approved"]);
  assert.deepEqual(ownership.received, []);
  assert.deepEqual(notice.details, {
    discovery: record.id,
    operation: store.get(record.id).handoff?.operation,
    dispatch: ownership.dispatch.id,
    receipts: ["approved"],
  });
  session.appendCustomMessageEntry(
    notice.customType,
    notice.content,
    notice.display,
    notice.details,
  );
  await refresh();
  const receiptDeadline = performance.now() + 1_000;
  while (
    performance.now() < receiptDeadline &&
    store.get(record.id).handoff?.supervision?.received.length === 0
  ) {
    await Bun.sleep(5);
  }
  assert.deepEqual(store.get(record.id).handoff?.supervision?.received, ["approved"]);

  const detach = runner.getCommand("morris-end");
  assert.ok(detach);
  await detach.handler("", ctx);
  assert.match(await prompt(), /requested code changes directly/u);
  assert.equal((await write())?.block, undefined);
});

await test("a daily lead codes directly and can save and revise a private plan without a runtime handoff", async (t) => {
  const { project, discovery, store, ctx, session, prompt, save, firstTask, draft, approve } =
    await discoveryFixture(t);
  assert.match(await prompt(), /requested code changes directly/u);
  assert.equal(discovery.runtimeHandoff(ctx), undefined);
  const leaf = session.getLeafId();
  await assert.rejects(save({ ...draft, summary: " " }));
  await assert.rejects(
    save({ ...draft, tasks: [{ ...firstTask, assignment: undefined }] }),
    /Specify worker capability and reasoning/u,
  );
  await assert.rejects(
    save({
      ...draft,
      tasks: [{ ...firstTask, blockedBy: ["missing"] }],
    }),
  );
  assert.equal(session.getLeafId(), leaf);
  assert.deepEqual(store.list(project), []);

  const result = await save();
  assert.match(JSON.stringify(result.content), /Draft saved/u);
  const first = store.list(project)[0];
  assert.ok(first !== undefined);
  assert.equal(first.title, draft.summary);
  assert.equal(first.conversation, session.getSessionId());
  assert.deepEqual(first.leadPlan.draft, draft);
  assert.equal(first.specification, undefined);
  assert.equal(first.approved, undefined);
  assert.equal(first.graph, undefined);
  assert.equal(first.handoff, undefined);
  const marker = session.getLeafEntry();
  assert.ok(marker?.type === "custom");
  assert.deepEqual(marker.data, {
    id: first.id,
    project: first.project,
    session: session.getSessionId(),
  });
  const revised = {
    ...draft,
    summary: "Revised proposal for operator review",
  };
  await save(revised);
  assert.equal(store.list(project).length, 1);
  assert.equal(session.getLeafId(), marker.id);
  assert.deepEqual(store.get(first.id).leadPlan.draft, revised);
  await assert.rejects(approve.handler("", ctx), /morris.*specification/iu);
  assert.equal(store.get(first.id).approved, undefined);
  assert.equal(store.get(first.id).handoff, undefined);
  assert.equal(discovery.runtimeHandoff(ctx), undefined);
});

await test("local checklist reports persist, respect revisions and reset only changed work and its dependents", async (t) => {
  const { runner, toolContext, save, firstTask, draft, expectedRevision, store, project, prompt } =
    await discoveryFixture(t);
  const tool = runner.getToolDefinition("update_plan_progress");
  assert.ok(tool);
  const snapshot = () => expectedRevision(DocumentKind.Plan);
  const report = (updates: { key: string; status: string }[], guard = snapshot()) =>
    tool.execute("progress", { ...guard, updates }, undefined, undefined, toolContext);
  const review = { ...firstTask, key: "review", title: "Review the change", blockedBy: ["change"] };
  const docs = { ...firstTask, key: "docs", title: "Write the guide" };
  await save({ ...draft, tasks: [firstTask, review, docs] });
  const record = store.list(project)[0];
  assert.ok(record);
  const original = snapshot();
  const result = await report([
    { key: "change", status: "done" },
    { key: "review", status: "in_progress" },
    { key: "docs", status: "blocked" },
  ]);
  assert.match(JSON.stringify(result.content), /1\/3 done.*Review the change/u);
  // A second status mutation reuses the original token, with no read or capture between writes.
  await report([{ key: "review", status: "blocked" }], original);
  await report([{ key: "review", status: "in_progress" }], original);
  assert.deepEqual(snapshot(), original);
  assert.deepEqual(store.get(record.id).localProgress, {
    change: "done",
    review: "in_progress",
    docs: "blocked",
  });
  const resumed = await prompt();
  assert.match(resumed, /update_plan_progress/u);
  assert.match(JSON.stringify(await runner.emitContext([])), /review\\?":\\?"in_progress/u);
  await assert.rejects(
    report([
      { key: "review", status: "done" },
      { key: "missing", status: "done" },
    ]),
    /current local plan/u,
  );
  assert.equal(store.get(record.id).localProgress?.["review"], "in_progress");
  await save({
    ...draft,
    tasks: [{ ...firstTask, acceptance: "Also check the new case" }, review, docs],
  });
  assert.deepEqual(store.get(record.id).localProgress, { docs: "blocked" });
  await assert.rejects(report([{ key: "change", status: "done" }], original), /document changed/u);
  assert.equal(store.get(record.id).approved, undefined);
  assert.equal(store.get(record.id).handoff, undefined);
  store.change(record.id, (row) => {
    row.specification = readySpecification(row.revision);
  });
  assert.equal(store.get(record.id).localProgress, undefined);
  await assert.rejects(report([{ key: "docs", status: "done" }]), /standalone local plans/u);
});

await test("a daily lead can ask a standalone decision without creating a Morris draft", async (t) => {
  const { project, store, runner, toolContext, save } = await discoveryFixture(t);
  const ask = runner.getToolDefinition("ask_user_question");
  assert.ok(ask !== undefined);
  const question = { question: "Which marker should we retain?", options: [] };
  const ui = {
    ...toolContext,
    hasUI: true,
    ui: { ...toolContext.ui, input: () => Promise.resolve("Keep alpha.") },
  };
  const answer = await ask.execute("standalone", question, undefined, undefined, ui);
  assert.deepEqual(answer.details, { answer: { kind: "custom", text: "Keep alpha." } });
  assert.deepEqual(store.list(project), []);

  await save();
  const record = store.list(project)[0];
  assert.ok(record !== undefined);
  store.change(record.id, (row) => {
    row.specification = readySpecification(record.revision);
  });
  await assert.rejects(
    ask.execute("standalone", question, undefined, undefined, ui),
    /decisionId/u,
  );
  assert.deepEqual(store.get(record.id).specification?.exchange, undefined);
});

await test("structured specification edits fence revisions, cited coverage and settled decisions", async (t) => {
  const { project, store, runner, toolContext, save, expectedRevision } = await discoveryFixture(t);
  const initial = await save();
  assert(initial.content.length > 0);
  const record = store.list(project)[0];
  assert(record !== undefined);
  const fixture = readySpecification(record.revision);
  assert(fixture.draft.coverage !== undefined);
  fixture.draft.coverage.focus = "verification";
  store.change(record.id, (row) => {
    row.specification = fixture;
  });
  const tool = runner.getToolDefinition("update_specification");
  assert(tool !== undefined);
  assert.equal(runner.getToolDefinition("draft_implementation_plan"), undefined);
  const base = expectedRevision(DocumentKind.Specification);
  const amend = {
    op: "amend-requirement",
    id: "R1",
    changes: { acceptance: "The transcript bytes and order match." },
  };
  const call = async (input: object, revision = base) => {
    await runner.emitContext([]);

    return tool.execute(
      "update-spec",
      { ...revision, coverage: { assessments: [] }, ...input },
      undefined,
      undefined,
      toolContext,
    );
  };
  await assert.rejects(
    call({ operations: [amend] }),
    /Reassess properties whose cited evidence changed/u,
  );
  await assert.rejects(
    call({
      operations: [
        { op: "amend-decision", id: "D20", changes: { evidence: "A different reason" } },
      ],
    }),
    /Preserve settled decision/u,
  );
  assert.deepEqual(store.get(record.id).specification, fixture);

  const successor = {
    id: "D21",
    decision: "Use local integration after recording verification.",
    disposition: "resolved",
    basis: "decided",
    evidence: "The operator needs a recorded verification result.",
    uncertainty: "None",
    supersedes: "D20",
  };
  const coverage = fixture.draft.coverage;
  const reply = await call({
    operations: [amend, { op: "add-decision", decision: successor }],
    deliveryPolicy: { decisionId: "D21", pullRequests: "none" },
    coverage: {
      assessments: coverage.assessments.filter(({ reason }) => reason?.includes("R1") === true),
    },
  });
  const accepted = store.get(record.id).specification;
  assert(accepted?.draft !== undefined && accepted.draft !== null);
  assert.deepEqual(accepted.draft.decisions, [
    { ...fixture.draft.decisions[0], disposition: "superseded" },
    successor,
  ]);
  assert.equal(accepted.draft.requirements[0]?.acceptance, amend.changes.acceptance);
  assert.deepEqual(draftCoverage(accepted.draft), coverage);
  assert.match(JSON.stringify(reply.content), /D20.*D21/u);
  await assert.rejects(call({ operations: [amend] }), /document changed/u);
  store.change(record.id, (row) => {
    assert(row.specification !== undefined);
    row.specification.status = SpecStatus.Frozen;
  });
  await assert.rejects(
    call({ operations: [amend] }, expectedRevision(DocumentKind.Specification)),
    /spec-reopen/u,
  );
});

await test("Morris requires a complete baseline and merges affected assessments after a plan change", async (t) => {
  const { project, store, runner, toolContext, save, assess, draft, firstTask, ctx } =
    await discoveryFixture(t);
  await save();
  const record = store.list(project)[0];
  assert.ok(record !== undefined);
  const first = readySpecification(record.revision);
  const initial = first.draft.coverage;
  assert.ok(initial !== undefined);
  store.change(record.id, (row) => {
    row.specification = { ...first, draft: null, coverageRevision: undefined };
  });
  const snapshot = () => {
    const spec = store.get(record.id).specification;
    assert.ok(spec !== undefined);
    return spec;
  };
  const ask = runner.getToolDefinition("ask_user_question");
  const freeze = runner.getCommand("spec-freeze");
  assert.ok(ask !== undefined && freeze !== undefined);
  await assert.rejects(assess({ ...first.draft, coverage: undefined }));
  await assert.rejects(
    assess({
      ...first.draft,
      coverage: { ...initial, assessments: initial.assessments.slice(1) },
    }),
    /problem-first/u,
  );
  assert.equal(snapshot().draft, null);
  await assess(first.draft);
  const before = snapshot();
  const linked = { ...draft, tasks: [{ ...firstTask, requirements: ["R1"] }] };
  await save(linked);
  const pending = snapshot();
  assert.equal(pending.pendingReview?.cause, "plan");
  assert.deepEqual(pending.draft, before.draft);
  assert.ok(!coverageFresh(pending, record.revision));
  await assert.rejects(freeze.handler("", ctx), /review|assess/iu);
  await assert.rejects(
    ask.execute(
      "ask",
      { decisionId: "D1", question: "Apply where?", options: [] },
      undefined,
      undefined,
      {
        ...toolContext,
        hasUI: true,
      },
    ),
    /review|assessment/iu,
  );
  const verification = {
    propertyId: "verification",
    status: "partial",
    reason: "The linked task checks R1 in CI. A restored-session check is still missing.",
  };
  const coverage = { domains: initial.domains, assessments: [verification] };
  await assert.rejects(
    assess({ coverage: { ...coverage, domains: ["engineering", "writing"] } }),
    /audience/u,
  );
  await assert.rejects(
    assess({
      coverage: { ...coverage, assessments: [verification, verification] },
    }),
  );
  assert.deepEqual(snapshot(), pending);
  await assess({ coverage });
  const revised = snapshot();
  assert.ok(coverageFresh(revised, record.revision));
  const expected = initial.assessments.map((property) =>
    property.propertyId === verification.propertyId ? verification : property,
  );
  assert.deepEqual(revised.draft, {
    ...first.draft,
    coverage: { ...initial, assessments: expected },
  });
  assert.equal(revised.pendingReview, undefined);
  await save(linked);
  assert.deepEqual(snapshot(), revised);
});

await test("delivered operator input keeps property evidence and requires a disposition before freeze", async (t) => {
  const { project, store, runner, send, save, assess, ctx } = await discoveryFixture(t);
  await save();
  const record = store.list(project)[0];
  assert.ok(record !== undefined);
  const spec = readySpecification(record.revision);
  assert.ok(spec.draft.coverage !== undefined);
  spec.draft.coverage.focus = "verification";
  store.change(record.id, (row) => {
    row.specification = spec;
  });
  const snapshot = () => store.get(record.id).specification;
  await runner.emitInput("Possible change", undefined, "interactive", "steer");
  assert.deepEqual(snapshot(), spec);
  await runner.emitInput("Review the proposed beads", undefined, "extension");
  await send("Review the proposed beads");
  assert.deepEqual(snapshot(), spec);
  for (const kind of ["interactive", "rpc"] as const) {
    const question = "Which properties remain open?";
    await runner.emitInput(question, undefined, kind, "steer");
    await send(question);
    const pending = snapshot();
    assert.equal(pending?.pendingReview?.cause, "input");
    assert.deepEqual(pending.draft, spec.draft);
    await send(question);
    assert.notEqual(snapshot()?.pendingReview?.id, pending.pendingReview.id);
    assert.equal(pending.coverageRevision, spec.coverageRevision);
    const freeze = runner.getCommand("spec-freeze");
    assert.ok(freeze !== undefined);
    await assert.rejects(freeze.handler("", ctx), /review|incorporate|assess/iu);
    await assert.rejects(
      assess({ coverage: { domains: [], assessments: [] } }),
      /removing a property domain/u,
    );
    await assess({ coverage: { assessments: [] } });
    assert.deepEqual(snapshot(), spec);
  }
});

await test("a lead can acknowledge only the input and plan visible to its model request", async (t) => {
  const lead = await discoveryFixture(t);
  await lead.save();
  const [record] = lead.store.list(lead.project);
  assert.ok(record !== undefined);
  const initial = readySpecification(record.revision);
  lead.store.change(record.id, (row) => {
    row.specification = initial;
  });
  const other = await lead.openLead();
  const select = other.runner.getCommand("discoveries");
  assert.ok(select !== undefined);
  await select.handler("", {
    ...other.ctx,
    hasUI: true,
    ui: {
      ...other.ctx.ui,
      select: (_title, options) => Promise.resolve(options[0]),
    },
  });
  const draftTool = lead.runner.getToolDefinition("draft_specification");
  const planTool = lead.runner.getToolDefinition("draft_plan");
  assert.ok(draftTool !== undefined && planTool !== undefined);
  const acknowledge = (revision: ReturnType<typeof lead.expectedRevision>) =>
    draftTool.execute(
      "assess",
      { coverage: { assessments: [] }, ...revision },
      undefined,
      undefined,
      lead.toolContext,
    );

  const question = "Which properties are open?";
  const correction = "Limit transcript recovery to the local checkout.";
  const visible = await lead.send(question);
  const transcript = await lead.runner.emitContext([visible]);
  assert.deepEqual(
    transcript.filter(({ role }) => role === "user"),
    [visible],
  );
  const beforeCorrection = lead.expectedRevision(DocumentKind.Specification);
  await other.send(correction);
  const pending = lead.store.get(record.id);
  const staleRequest = /discovery changed since the model's last request/iu;
  await assert.rejects(acknowledge(beforeCorrection), staleRequest);
  assert.deepEqual(lead.store.get(record.id), pending);

  // Either lead can recover both messages even when its transcript has been compacted.
  const context = JSON.stringify(await lead.runner.emitContext([]));
  assert.ok(context.includes(question) && context.includes(correction));
  assert.ok(context.indexOf(question) < context.indexOf(correction));
  await draftTool.execute(
    "incorporate",
    {
      ...initial.draft,
      scope: [correction],
      ...lead.expectedRevision(DocumentKind.Specification),
      coverage: {
        domains: ["engineering"],
        assessments: [
          {
            propertyId: "scope",
            status: "satisfied",
            reason: correction,
          },
        ],
      },
    },
    undefined,
    undefined,
    lead.toolContext,
  );
  const revised = lead.store.get(record.id).specification;
  assert.deepEqual(revised?.draft?.scope, [correction]);
  assert.equal(revised.pendingReview, undefined);

  await lead.runner.emitContext([]);
  const beforePlan = lead.expectedRevision(DocumentKind.Plan);
  const beforePlanSpec = lead.expectedRevision(DocumentKind.Specification);
  const next = {
    ...other.draft,
    summary: "Verify restore from the local transcript only",
  };
  await other.save(next);
  const changedPlan = lead.store.get(record.id);
  await assert.rejects(acknowledge(beforePlanSpec), staleRequest);
  await assert.rejects(
    planTool.execute(
      "old-plan",
      { ...lead.draft, ...beforePlan },
      undefined,
      undefined,
      lead.toolContext,
    ),
    staleRequest,
  );
  assert.deepEqual(lead.store.get(record.id), changedPlan);
  assert.ok(JSON.stringify(await lead.runner.emitContext([])).includes(next.summary));
  await acknowledge(lead.expectedRevision(DocumentKind.Specification));
  assert.equal(lead.store.get(record.id).specification?.pendingReview, undefined);
});

await test("only the current assessed specification and linked plan can reach handoff review", async (t) => {
  const {
    project,
    authority,
    target,
    discovery,
    store,
    ctx,
    runner,
    prompt,
    send,
    save,
    assess,
    firstTask,
    draft,
    approve,
    review,
    reviewUI,
  } = await discoveryFixture(t);
  await save();
  const first = store.list(project)[0];
  assert.ok(first !== undefined);
  store.change(first.id, (row) => {
    row.specification = readySpecification(row.revision);
  });
  const guidance = await prompt();
  assert.match(guidance, /Morris/u);
  assert.doesNotMatch(guidance, /\bSocrates\b/u);
  assert.match(guidance, /\/morris-status inspect/u);
  assert.match(guidance, /\/morris-end/u);
  assert.doesNotMatch(guidance, /[/$]socrates\b/u);
  assert.match(guidance, /morris_research_workspace/u);
  assert.match(guidance, /does not authorize changing tracked source/u);
  const linked = {
    ...draft,
    tasks: [{ ...firstTask, requirements: ["R1"] }],
  };
  await save(linked);
  await assert.rejects(
    save({ ...draft, tasks: [{ ...firstTask, requirements: ["R9"] }] }),
    /current specification/u,
  );
  await assert.rejects(approve.handler("", ctx), /assess|review/u);
  store.change(first.id, (row) => {
    const spec = readySpecification(row.revision);
    spec.draft.requirements[0] = {
      id: "R1",
      outcome: "Recover the transcript",
      acceptance: "Recovered bytes and timestamp match.",
    };
    row.specification = {
      ...spec,
      coverageRevision: coverageToken(spec),
      status: SpecStatus.Frozen,
      approvalAt: "2026-11-24T00:00:00Z",
    };
  });
  await assert.rejects(approve.handler("", ctx), /current frozen specification/u);
  await save();
  await send("Check how the revised plan verifies R1.");
  assert.equal(store.get(first.id).specification?.pendingReview?.cause, "input-and-plan");
  await assert.rejects(approve.handler("", ctx), /review|assess/iu);
  const frozen = store.get(first.id).specification;
  assert.ok(frozen?.draft !== null && frozen?.draft !== undefined);
  await assert.rejects(assess({ ...frozen.draft, objective: "Changed" }), /spec-reopen/u);
  await assert.rejects(
    assess({
      ...frozen.draft,
      coverage: {
        domains: [],
        assessments: coverageProperties(frozen.draft)
          .filter(({ domain }) => domain === "universal")
          .map(({ id, status, reason }) => ({
            propertyId: id,
            status,
            reason,
          })),
      },
    }),
    /spec-reopen/u,
  );
  await assess(frozen.draft);
  assert.equal(store.get(first.id).specification?.approvalAt, frozen.approvalAt);
  await assert.rejects(approve.handler("", ctx), /Cover every specification requirement/u);
  await save(linked);
  await assess(frozen.draft);

  const fixturePath = process.env["PATH"];
  assert.ok(fixturePath !== undefined);
  process.env["PATH"] = project;
  try {
    await approve.handler("", { ...ctx, ui: reviewUI });
    assert.equal(review.openings, 1);

    const confirmedUI = { ...ctx.ui };
    t.mock.method(confirmedUI, "custom", () => Promise.resolve(true));
    await assert.rejects(approve.handler("", { ...ctx, ui: confirmedUI }), /Install Producer/u);
    assert.equal(store.get(first.id).handoff, undefined);
    assert.equal(discovery.runtimeHandoff(ctx), undefined);
  } finally {
    process.env["PATH"] = fixturePath;
  }

  const handoff = store.beginHandoff(store.get(first.id), {
    ...target,
    id: authority,
  });
  assert.deepEqual(discovery.runtimeHandoff(ctx), store.get(handoff.id).handoff);
  const handedOff = store.change(
    first.id,
    (row) => {
      assert.ok(row.handoff !== undefined);
      row.handoff.phase = HandoffPhase.Complete;
      row.approved = planDigest(linked);
      row.graph = { root: "studio-1", [firstTask.key]: "studio-1.1" };
    },
    true,
  );
  assert.match(await prompt(), /requested code changes directly/u);
  assert.doesNotMatch(await prompt(), /Investigate with read-only tools/u);
  await assert.rejects(save(), /already approved/u);
  await assert.rejects(assess(frozen.draft), /Start or refresh/u);
  const recover = runner.getToolDefinition("recover_morris_work");
  assert.ok(recover !== undefined);
  assert.ok("type" in recover.parameters);
  assert.equal(recover.parameters.type, "object");
  await assert.rejects(
    recover.execute(
      "correct",
      { action: "correct", bead: "studio-1.1" },
      undefined,
      undefined,
      runner.createToolContext("correct", undefined),
    ),
    /Correct and replace need/u,
  );
  const inspected = await recover.execute(
    "inspect",
    { action: "inspect" },
    undefined,
    undefined,
    runner.createToolContext("inspect", undefined),
  );
  assert.match(JSON.stringify(inspected.content), /studio-1\.1/u);
  await recover.execute(
    "revise",
    { action: "revise" },
    undefined,
    undefined,
    runner.createToolContext("revise", undefined),
  );
  assert.deepEqual(store.get(first.id), handedOff);
  const followup = store.list(project).find((row) => row.revises?.discovery === first.id);
  assert.ok(followup !== undefined);
  assert.equal(followup.revises?.root, "studio-1");
  assert.equal(followup.specification?.status, SpecStatus.Interrogating);
  assert.equal(followup.specification.version, frozen.version + 1);
  assert.equal(followup.leadPlan.draft, null);
  assert.equal(discovery.runtimeHandoff(ctx), undefined);

  const end = runner.getCommand("morris-end");
  assert.ok(end !== undefined);
  await end.handler("", ctx);
  assert.match(await prompt(), /requested code changes directly/u);
  assert.equal(discovery.runtimeHandoff(ctx), undefined);
  assert.equal(store.get(first.id).approved, planDigest(linked));
});

await test("a legacy assessment cannot authorize a plan revised after freeze before the upgrade", async (t) => {
  const {
    project,
    store,
    save,
    assess,
    draft,
    firstTask,
    reviewUI,
    ctx,
    approve,
    review,
    authority,
    target,
  } = await discoveryFixture(t);
  await save();
  const record = store.list(project)[0];
  assert.ok(record !== undefined);
  const frozen = readySpecification(record.revision);
  const legacyStamp = specificationToken(frozen);
  const changedPlan = draftSchema.parse({
    ...draft,
    tasks: [
      {
        ...firstTask,
        requirements: ["R1"],
        delivery: "local",
        acceptance: "Verify the revised result",
      },
    ],
  });
  const saved = store.change(record.id, (row) => {
    row.specification = {
      ...frozen,
      status: SpecStatus.Frozen,
      approvalAt: "2026-11-24T00:00:00Z",
      coverageRevision: legacyStamp,
    };
    row.planSpecificationRevision = legacyStamp;
    row.leadPlan.draft = changedPlan;
  });

  await save(changedPlan);
  await assert.rejects(approve.handler("", ctx), /Reassess properties/u);
  assert.equal(review.openings, 0);
  // Previously submitted operations reconcile the exact original graph, even with older evidence.
  assert.deepEqual(
    handoffDraft({
      ...saved,
      handoff: {
        operation: randomUUID(),
        phase: HandoffPhase.Uncertain,
        revision: saved.revision,
        digest: planDigest(changedPlan),
        target: { ...target, id: authority },
      },
    }),
    changedPlan,
  );

  await assert.rejects(assess({ coverage: { domains: ["engineering"], assessments: [] } }));
  assert.deepEqual(store.get(record.id), saved);
  await assess(frozen.draft);
  const refreshed = store.get(record.id);
  assert.equal(refreshed.planSpecificationRevision, legacyStamp);
  assert.equal(refreshed.specification?.coverageRevision, coverageToken(frozen));
  await approve.handler("", { ...ctx, ui: reviewUI });
  assert.equal(review.openings, 1);
});

await test("the frozen publication decision assigns PRs to the intended beads and survives final review", async (t) => {
  const { project, store, save, assess, firstTask, draft, approve, ctx, reviewUI, review, runner } =
    await discoveryFixture(t);
  await save();
  const record = store.list(project)[0];
  assert.ok(record !== undefined);
  store.change(record.id, (row) => {
    const spec = readySpecification(row.revision);
    const decision = spec.draft.decisions[0];
    assert.ok(decision !== undefined);
    decision.decision = "Publish the CLI bead for manual merge.";
    decision.evidence = "The operator selected the CLI as the publishing bead.";
    spec.draft.deliveryPolicy = {
      decisionId: "D20",
      pullRequests: "selected",
      publish: ["cli"],
      merge: "manual",
    };
    row.specification = {
      ...spec,
      coverageRevision: coverageToken(spec),
      status: SpecStatus.Frozen,
      approvalAt: "2026-11-24T00:00:00Z",
    };
  });
  const prep = { ...firstTask, requirements: ["R1"], owns: ["lib"] };
  const cli = {
    ...prep,
    key: "cli",
    title: "Ship the CLI",
    owns: ["cli"],
    blockedBy: [prep.key],
  };
  const frozen = store.get(record.id).specification;
  assert.ok(frozen?.draft !== undefined);
  await save({ ...draft, tasks: [prep] });
  await assess(frozen.draft);
  await assert.rejects(approve.handler("", ctx), /missing publishing beads: cli/u);
  await save({ ...draft, tasks: [prep, cli] });
  await assess(frozen.draft);
  const approvedDraft = store.get(record.id).leadPlan.draft;
  assert.ok(approvedDraft != null);
  assert.deepEqual(
    approvedDraft.tasks.map((task) => [task.key, task.delivery]),
    [
      [prep.key, "local"],
      ["cli", "pull-request"],
    ],
  );
  assert.equal(approvedDraft.pullRequestMerge, "manual");
  const revise = runner.getCommand("plan-delivery");
  assert.ok(revise !== undefined);
  await assert.rejects(revise.handler("cli local", ctx), /conflicts with decision D20/u);
  assert.deepEqual(store.get(record.id).leadPlan.draft, approvedDraft);
  await approve.handler("", { ...ctx, ui: reviewUI });
  assert.equal(review.openings, 1);
  assert.equal(store.get(record.id).handoff, undefined);
});

await test("ending discovery preserves the unfinished specification and leaves no runtime receipt", async (t) => {
  const { project, discovery, store, ctx, runner, prompt, save } = await discoveryFixture(t);
  await save();
  const record = store.list(project)[0];
  assert.ok(record !== undefined);
  const open = store.change(record.id, (row) => {
    row.specification = readySpecification(row.revision);
  });
  const end = runner.getCommand("morris-end");
  assert.ok(end !== undefined);
  await end.handler("", ctx);
  assert.deepEqual(store.get(record.id), open);
  assert.equal(discovery.runtimeHandoff(ctx), undefined);
  assert.match(await prompt(), /requested code changes directly/u);
});

await test("legacy handoffs keep their receipt when switching conversations and projects", async (t) => {
  const {
    project,
    other,
    authority,
    target,
    store,
    ctx,
    session,
    toolContext,
    save,
    draft,
    approve,
    review,
    reviewUI,
  } = await discoveryFixture(t);
  await save();
  const first = store.list(project)[0];
  assert.ok(first !== undefined);
  // A fresh session cannot inherit the previous session's selected discovery.
  session.newSession();
  await save();
  const second = store.list(project)[0];
  assert.ok(second !== undefined);
  assert.notEqual(second.id, first.id);
  assert.equal(second.conversation, session.getSessionId());
  assert.deepEqual(store.get(first.id).leadPlan.draft, draft);
  const pending = store.change(second.id, (row) => {
    // A standalone pre-Socrates handoff from an older release.
    row.handoff = {
      operation: randomUUID(),
      revision: row.revision,
      phase: HandoffPhase.Uncertain,
      digest: planDigest(draft),
      target: { ...target, id: authority },
    };
  });
  await assert.rejects(save(), /handoff is pending or uncertain/u);
  assert.deepEqual(store.get(second.id), pending);
  await approve.handler("", { ...ctx, ui: reviewUI });
  assert.equal(review.openings, 1);
  assert.deepEqual(store.get(second.id), pending);
  // A marker from a different project cannot authorize editing that project.
  await save(draft, { ...toolContext, cwd: other });
  assert.equal(store.list(other).length, 1);
  assert.deepEqual(store.get(second.id).leadPlan.draft, draft);
  assert.equal(store.list(project).length, 2);
  session.appendCustomEntry("studio:discovery", {
    id: "00000000-0000-4000-8000-000000000000",
    project: first.project,
  });
  await assert.rejects(save(), /Unknown discovery/u);
  assert.equal(store.list(project).length, 2);

  const retained = store.get(second.id);
  assert.ok(retained.handoff !== undefined);
  const resumed = store.beginHandoff(retained, retained.handoff.target);
  assert.equal(resumed.handoff?.operation, retained.handoff.operation);
  assert.deepEqual(store.get(second.id).handoff, {
    ...retained.handoff,
    phase: HandoffPhase.Pending,
  });
});

await test("a fork requires an explicit selection to reuse a parent discovery", async (t) => {
  const { project, store, runner, session, save, draft } = await discoveryFixture(t);
  await save();
  const first = store.list(project)[0];
  assert.ok(first !== undefined);
  store.change(first.id, (row) => {
    row.approved = planDigest(draft);
  });
  // A fork can navigate before its tombstone without reviving parent authority.
  const parentRecord = store.get(first.id);
  session.newSession({ parentSession: "fixture-parent.jsonl" });
  const inherited = session.appendCustomEntry("studio:discovery", {
    id: first.id,
    project: first.project,
  });
  await runner.emit({
    type: "session_start",
    reason: "fork",
    previousSessionFile: "fixture-parent.jsonl",
  });
  const tombstone = session.getLeafEntry();
  assert.ok(tombstone?.type === "custom");
  assert.deepEqual(tombstone.data, {
    id: null,
    project: first.project,
    session: session.getSessionId(),
  });
  session.branch(inherited);
  await save();
  const child = store.list(project)[0];
  assert.ok(child !== undefined);
  assert.notEqual(child.id, first.id);
  assert.equal(child.conversation, session.getSessionId());
  assert.deepEqual(store.get(first.id), parentRecord);
  // An explicit child-session selection follows normal approval rules.
  session.appendCustomEntry("studio:discovery", {
    id: first.id,
    project: first.project,
    session: session.getSessionId(),
  });
  await assert.rejects(save(), /already approved/u);
  assert.deepEqual(store.get(first.id), parentRecord);
});

await test("a lead can change merge policy only after a handoff to the configured project authority", async (t) => {
  const { state, project, authority, target, store, runner, toolContext, save, draft } =
    await discoveryFixture(t);
  const policy = runner.getToolDefinition("studio_project_merge_policy");
  assert.ok(policy !== undefined);
  const update = () =>
    policy.execute(
      "policy",
      { merge: "on", reason: "Use the reviewed merge policy" },
      undefined,
      undefined,
      toolContext,
    );
  await assert.rejects(update(), /Approve a Morris plan/u);
  await save();
  const record = store.list(project)[0];
  assert.ok(record !== undefined);
  await assert.rejects(update(), /Approve a Morris plan/u);
  assert.equal(existsSync(join(state, "runtime.sqlite")), false);

  store.change(record.id, (row) => {
    row.approved = planDigest(draft);
    row.handoff = {
      operation: randomUUID(),
      revision: row.revision,
      digest: row.approved,
      phase: HandoffPhase.Complete,
      target: {
        ...target,
        id: authority,
        source: { ...target.source, url: "http://127.0.0.1:8" },
      },
    };
  });
  await assert.rejects(update(), /Configure this runtime project/u);
  assert.equal(existsSync(join(state, "runtime.sqlite")), false);
  store.change(record.id, (row) => {
    assert.ok(row.handoff !== undefined);
    row.handoff.target.source = target.source;
  });
  const previousSocket = process.env["STUDIO_PRODUCER_SOCKET"];
  const socket = join(state, "producer-api", "control.sock");
  process.env["STUDIO_PRODUCER_SOCKET"] = socket;
  t.after(() => {
    if (previousSocket === undefined) {
      delete process.env["STUDIO_PRODUCER_SOCKET"];
    } else {
      process.env["STUDIO_PRODUCER_SOCKET"] = previousSocket;
    }
  });
  let override: { enabled: boolean; actor: string; reason: string; at: string } | undefined;
  const close = await fixtureProducerSocket(socket, {
    setProjectMergePolicy({ projectId, sourceFingerprint, action, actor, reason }) {
      assert.equal(projectId, authority);
      assert.equal(sourceFingerprint, projectFingerprint(target.source));
      assert.deepEqual(action, { case: "enabled", value: true });
      assert.equal(reason, "Use the reviewed merge policy");
      override = { enabled: true, actor, reason, at: "2026-12-12T10:00:00Z" };
      return { policy: { project: authority, enabled: true, origin: "lead override", override } };
    },
    getProjectMergePolicy({ projectId }) {
      assert.equal(projectId, authority);
      assert.ok(override);
      return { policy: { project: authority, enabled: true, origin: "lead override", override } };
    },
  });
  t.after(close);
  const result = await update();
  assert.match(JSON.stringify(result.content), /lead override/u);
  assert.equal(existsSync(join(state, "runtime.sqlite")), false);
});

await test("a recorded answer survives draft replays until its decision and question are updated", async (t) => {
  const { project, store, runner, toolContext, save, assess, expectedRevision } =
    await discoveryFixture(t);
  await save();
  const record = store.list(project)[0];
  assert.ok(record !== undefined);
  const spec = readySpecification(record.revision);
  store.change(record.id, (row) => {
    row.specification = spec;
  });
  const question = "How long should we retain each transcript?";
  const decision = {
    id: "D21",
    decision: "Set transcript retention",
    disposition: "open",
    basis: "observed",
    evidence: "The brief requests retention.",
    uncertainty: question,
  };
  const draft = {
    ...spec.draft,
    decisions: [...spec.draft.decisions, decision],
    blockingQuestions: [question],
  };
  await assess(draft);
  const ask = runner.getToolDefinition("ask_user_question");
  assert.ok(ask !== undefined);
  const answer = "Keep production transcripts for seven days. Decide sandbox retention separately.";
  initTheme("dark", false);
  const terminal = new ProcessTerminal();
  Object.defineProperties(terminal, { rows: { value: 24 }, columns: { value: 80 } });
  terminal.hideCursor = () => {};
  const tui = new TuiAltScreen(terminal);
  await runner.emitContext([]);
  await ask.execute(
    "retention",
    { decisionId: decision.id, question, options: [] },
    undefined,
    undefined,
    {
      ...toolContext,
      hasUI: true,
      ui: {
        ...toolContext.ui,
        custom(factory, options) {
          return new Promise((resolve, reject) => {
            Promise.resolve(factory(tui, theme, new KeybindingsManager(), resolve))
              .then((component) => {
                assert.equal(options?.overlay, true);
                const handle = tui.showOverlay(component, { width: "100%" });
                options.onHandle?.(handle);
                component.render(80);
                component.handleInput?.(`\x1b[200~${answer}\x1b[201~`);
                component.handleInput?.("\r");
                handle.hide();
                component.dispose?.();
              })
              .catch(reject);
          });
        },
      },
    },
  );
  const answered = store.get(record.id).specification;
  assert.equal(answered?.exchange?.answer?.text, answer);
  const replay = {
    ...draft,
    coverage: { domains: ["engineering"], assessments: [] },
  };
  await assert.rejects(assess(replay), /recorded answer.*D21/u);
  await assert.rejects(
    assess({ ...replay, objective: "Retain transcripts for debugging" }),
    /recorded answer.*D21/u,
  );
  assert.deepEqual(store.get(record.id).specification, answered);

  const remaining = "How long should sandbox transcripts be retained?";
  const partial = { ...decision, evidence: answer, uncertainty: remaining };
  const edit = runner.getToolDefinition("update_specification");
  assert(edit !== undefined);
  const revision = expectedRevision(DocumentKind.Specification);
  await runner.emitContext([]);
  await edit.execute(
    "answer-amend",
    {
      ...revision,
      operations: [
        {
          op: "amend-decision",
          id: decision.id,
          changes: { evidence: answer, uncertainty: remaining },
        },
        { op: "resolve-question", question },
        { op: "add-question", question: remaining },
      ],
      coverage: { assessments: [] },
    },
    undefined,
    undefined,
    toolContext,
  );
  const saved = store.get(record.id).specification;
  assert.equal(saved?.exchange, undefined);
  assert.deepEqual(saved?.draft?.decisions.at(-1), partial);
  assert.deepEqual(saved.draft.blockingQuestions, [remaining]);
});

await test("Morris validates native Markdown edits and binds approval to the reviewed files without Code Mode", async (t) => {
  const lead = await discoveryFixture(t);
  const { runner, ctx, runtime, project, store, toolContext } = lead;
  runtime.sendUserMessage = () => undefined;
  const start = runner.getCommand("morris");
  const tool = runner.getToolDefinition("validate_morris_documents");
  const command = runner.getCommand("morris-validate");
  assert.ok(start && tool && command);
  await start.handler("--markdown Operator grants", ctx);
  const record = store.list(project)[0];
  assert.ok(record);
  const directory = join(lead.state, "drafts", record.id);
  const blocked = join(lead.state, "drafts");
  await writeFile(blocked, "unavailable");
  const warning = await lead.prompt();
  assert.match(warning, /Selected discovery · Operator grants/u);
  assert.match(warning, /Morris draft storage is unavailable/u);
  await rm(blocked);
  const guidance = await lead.prompt();
  assert.ok(guidance.includes(directory));
  assert.match(guidance, /validate_morris_documents/u);
  const spec = join(directory, "spec.md");
  const plan = join(directory, "plan.md");
  const source = `# Carrier isolation

Restrict changes to assigned carriers.

## Scope

- Local fixtures

## Requirements

### Reject unauthorized changes

The application must reject requests outside the grant.

**Acceptance**

- An unassigned carrier returns 403.

## Decisions

### Stay local

Run locally.

**Why** Avoid live writes.

**Pull requests** None

**Uncertainty** Live credentials are untested.
`;
  const proposal = `# Local checks

Check requests before dispatch.

## Tasks

### Enforce grants

Use the current grant.

**Covers** [Reject unauthorized changes](spec.md#reject-unauthorized-changes)

**Owns** \`api\`

**Done when** Denied requests never reach the worker.

**Verify** Inspect the empty queue.
`;
  const validate = async () => {
    await runner.emitContext([]);
    const expected = lead.expectedRevision(DocumentKind.Specification);
    const planRevision = lead.expectedRevision(DocumentKind.Plan).expectedRevision;

    return tool.execute(
      "validate",
      { ...expected, ...(planRevision === undefined ? {} : { planRevision }) },
      undefined,
      undefined,
      toolContext,
    );
  };
  const write = createWriteTool(project);
  await write.execute("spec", { path: spec, content: source });
  await validate();
  await write.execute("plan", { path: plan, content: proposal });
  await validate();
  const old = lead.expectedRevision(DocumentKind.Specification);
  const changed = source.replace("returns 403", "returns 403 and queues nothing");
  await createEditTool(project).execute("edit", {
    path: spec,
    edits: [{ oldText: "returns 403", newText: "returns 403 and queues nothing" }],
  });
  await validate();
  const updated = store.get(record.id);
  assert.equal(updated.specification?.markdown?.spec, changed);
  assert.equal(await readFile(spec, "utf8"), changed);
  assert.equal(updated.leadPlan.draft?.tasks[0]?.delivery, "local");
  assert.throws(() => handoffDraft(updated, true));
  await runner.emitContext([]);
  await assert.rejects(tool.execute("stale", old, undefined, undefined, toolContext), /changed/u);
  await writeFile(spec, changed.replace("**Acceptance**\n\n", ""));
  await assert.rejects(validate(), /spec.md:11.*Reject unauthorized changes.*Acceptance/u);
  await writeFile(spec, changed);
  const broken = proposal.replace("**Owns**", "**After** [Missing](#missing)\n\n**Owns**");
  await writeFile(plan, broken);
  await assert.rejects(validate(), /plan.md:13.*Enforce grants.*#missing/u);
  assert.equal(await readFile(plan, "utf8"), broken);
  assert.deepEqual(store.get(record.id), updated);
  await writeFile(plan, proposal);
  await command.handler("", ctx);
  assert.deepEqual(store.get(record.id), updated);
  const coverage = readySpecification(record.revision).draft.coverage;
  assert(coverage !== undefined);
  const first = coverage.assessments[0];
  assert(first !== undefined);
  first.reason = "Retained evidence from the staging grant fixture.";
  await lead.assess({ coverage });
  const resumedContext = JSON.stringify(await runner.emitContext([]));
  assert.match(resumedContext, /Saved property assessments/u);
  assert.match(resumedContext, /Retained evidence from the staging grant fixture/u);
  const ready = store.get(record.id);
  assert.equal(handoffDraft(ready, true).tasks[0]?.key, "enforce-grants");
  const approve = () =>
    store.beginHandoff(
      ready,
      { ...lead.target, id: lead.authority },
      undefined,
      false,
      undefined,
      new Date().toISOString(),
    );
  await writeFile(plan, `${proposal}\n`);
  assert.throws(approve, /files changed/u);
  await writeFile(plan, proposal);
  const approved = approve();
  await writeFile(plan, broken);
  assert.deepEqual(handoffDraft(store.get(record.id)), approved.leadPlan.draft);
});

await test("native discoveries keep only their binding while legacy sessions remain readable", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "studio-native-discovery-"));
  const project = join(directory, "project");
  await mkdir(project);
  const store = new Discoveries(join(directory, "state"));
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const legacy = store.create(project, "legacy-session", "Legacy");
  const native = store.create(project, "native-session", "Native", {
    project: legacy.project,
    change: "native-example",
  });
  assert.equal(store.get(legacy.id).openSpec, undefined);
  assert.equal(store.get(native.id).openSpec?.change, "native-example");
  assert.throws(
    () =>
      store.change(native.id, (row) => {
        row.localProgress = { example: LocalTaskStatus.Done };
      }),
    /parallel Studio plan/u,
  );
  assert.equal(store.get(native.id).localProgress, undefined);
  assert.throws(
    () =>
      store.change(native.id, (row) => {
        delete row.openSpec;
      }),
    /silently removed/u,
  );
});
