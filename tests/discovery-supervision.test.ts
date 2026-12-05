import assert from "node:assert/strict";
import { test } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { defaultPaneKeybindings } from "../components/pane-keybindings.ts";
import { discoverySchema, HandoffPhase } from "../discovery/model.ts";
import { supervisionPanel, supervisionRows } from "../discovery/supervision-panel.ts";
import { inspectSupervisionGoal, supervisionStatus } from "../discovery/supervision.ts";
import { ExecutionPhase } from "../execution/phase.ts";
import type { RuntimeStatus } from "../execution/status.ts";
import { executionSchema, VerificationPhase } from "../execution/store.ts";
import { activeWorkerPanes } from "../execution/worker-terminal.ts";

const project = crypto.randomUUID();
const revision = crypto.randomUUID();
const session = crypto.randomUUID();
const operation = crypto.randomUUID();
const record = discoverySchema.parse({
  id: crypto.randomUUID(),
  title: "Approved work",
  project: "/fixture",
  conversation: session,
  revision,
  leadPlan: {
    mode: "planning",
    draft: {
      summary: "Two approved tasks",
      tasks: [
        {
          key: "one",
          title: "First file",
          description: "Write it",
          acceptance: "Check it",
        },
        {
          key: "two",
          title: "Second file",
          description: "Write it",
          acceptance: "Check it",
          delivery: "pull-request",
        },
      ],
    },
  },
  approved: "approved",
  graph: { root: "work-root", one: "work-one", two: "work-two" },
  handoff: {
    operation,
    revision,
    digest: "approved",
    phase: HandoffPhase.Complete,
    target: {
      id: project,
      root: "/fixture",
      source: { projectId: project, url: "http://127.0.0.1:8080" },
      base: "main",
      beadsWorkspace: "/fixture",
      beadsDatabase: "fixture",
      profile: "work",
    },
    supervision: { session },
  },
});

function completed(bead: string) {
  return executionSchema.parse({
    id: crypto.randomUUID(),
    project,
    profile: "work",
    phase: ExecutionPhase.Complete,
    bead: {
      id: bead,
      title: "Completed file",
      status: "closed",
      revision: "latest",
      metadata: { "studio.graph": revision, "studio.approval": "approved" },
    },
    verification: {
      summary: "",
      check: ["/usr/bin/true"],
      exitCode: 0,
      gitHead: "old",
      gitState: "state",
      output: "",
    },
    check: ["/usr/bin/true"],
    verifier: { phase: VerificationPhase.Complete },
    integration: "integration",
    review: "reviewed",
    message: "Beads closure confirmed",
  });
}

await test("a goal reports completion only from matching verification, review and delivery receipts", () => {
  const one = completed("work-one");
  const two = completed("work-two");
  const unrelated = completed("work-other");
  assert.equal(supervisionStatus(record, [unrelated])?.complete, 0);
  assert.equal(supervisionStatus(record, [one, { ...two, project: crypto.randomUUID() }])?.complete, 1);
  assert.equal(supervisionStatus(record, [one, two])?.state, "Attention needed");
  assert.equal(supervisionStatus(record, [one, { ...two, merged: "merge" }])?.state, "Complete");
  const manual = executionSchema.parse({
    ...one,
    check: [],
    verification: { ...one.verification, check: [], exitCode: null },
  });
  assert.equal(supervisionStatus(record, [manual, { ...two, merged: "merge" }])?.state, "Complete");
  assert.equal(
    supervisionStatus(record, [
      { ...manual, review: undefined },
      { ...two, merged: "merge" },
    ])?.state,
    "Attention needed",
  );
});

await test("a pending or uncertain handoff has no dispatchable supervision receipts", () => {
  const handoff = record.handoff;
  assert.ok(handoff !== undefined);
  for (const phase of [HandoffPhase.Pending, HandoffPhase.Uncertain]) {
    const goal = supervisionStatus({ ...record, handoff: { ...handoff, phase } }, []);
    assert.equal(goal?.state, "Queuing");
    assert.deepEqual(goal.receipts, []);
  }
  assert.equal(supervisionStatus({ ...record, handoff: { ...handoff, supervision: undefined } }, []), undefined);
});

await test("the supervision panel leads with the blocking evidence and wraps the whole message", () => {
  const waiting = completed("work-two");
  const status = supervisionStatus(record, [
    completed("work-one"),
    {
      ...waiting,
      phase: ExecutionPhase.Parked,
      reviewFinding: "The reviewer needs a second source to confirm the second file.",
      message: "Raw runtime diagnostics",
    },
  ]);
  assert.ok(status);
  for (const width of [34, 118]) {
    const { header, body } = supervisionRows(
      {
        ...status,
        title: record.title,
        root: record.graph?.["root"],
        noticePending: true,
      },
      width,
      { fg: (_color, text) => text, bold: (text) => text },
    );
    assert.ok([...header, ...body].every((line) => visibleWidth(line) <= width));
    const text = stripTerminalSequences(body.join(" "));
    assert.match(
      text,
      /Needs attention.*Second file.*Changes requested.*work-two.*The reviewer needs a second source to confirm the second file.*Verified.*First file.*Commit integrat.*Root bead.*work-root/u,
    );
    assert.match(header.join(" "), /1\/2 verified.*1 needs attention/u);
    assert.doesNotMatch(text, /Raw runtime diagnostics/u);
  }
});

await test("the goal reports the verifier exit without printing raw launch diagnostics", () => {
  const attempt = completed("work-one");
  assert.ok(attempt.verification);
  const status = supervisionStatus(record, [
    {
      ...attempt,
      phase: ExecutionPhase.Parked,
      verification: {
        ...attempt.verification,
        exitCode: 2,
        reason: "Private launch command",
        output: "Raw verifier output",
      },
    },
  ]);
  const row = status?.beads.find(({ id }) => id === "work-one");
  assert.ok(row);
  assert.equal(row.status, "Check failed");
  assert.match(row.detail ?? "", /Verification exited 2.*Studio dashboard/u);
  assert.doesNotMatch(row.detail ?? "", /Private launch command|Raw verifier output/u);
});

const terminal = { session: "workers", socket: "worker socket", tab: 3 };
const live = (bead: string, phase = ExecutionPhase.Running) => ({
  ...completed(bead),
  phase,
  hostTerminal: terminal,
  pid: 123,
  started: "original start",
  launchToken: crypto.randomUUID(),
});
const keys = {
  ...defaultPaneKeybindings.runtimeStatus,
  workerPane: ["x" as const],
  refreshMs: 2_000,
};
const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  getBgAnsi: () => "",
};

function goalFixture(attempts: RuntimeStatus["attempts"]) {
  type Adapters = NonNullable<Parameters<typeof inspectSupervisionGoal>[2]>;
  const switches: [string, number][] = [];
  const warnings: string[] = [];
  const inspected: string[] = [];
  const caller = {
    session: "lead",
    pane: 1,
    tab: 2,
    terminal: {
      identity: "lead socket",
      switchToPane(session: string, pane: number) {
        switches.push([session, pane]);
        return Promise.resolve();
      },
    },
  };
  const state = {
    current: structuredClone(record),
    caller: caller as typeof caller | undefined,
    socket: terminal.socket,
    session,
    attempts,
    commands: attempts.map(({ launchToken }) => `studio STUDIO_LAUNCH_TOKEN=${launchToken ?? ""}`),
    dead: new Set<string>(),
    observed: 0,
    afterObservation() {},
  };
  const ctx: Parameters<typeof inspectSupervisionGoal>[0] = {
    hasUI: true,
    sessionManager: { getSessionId: () => state.session },
    ui: {
      custom() {
        assert.fail("Use the isolated panel driver");
      },
      notify(text) {
        warnings.push(text);
      },
    },
  };
  const adapters: Adapters = {
    keys: () => Promise.resolve(keys),
    caller: () => Promise.resolve(state.caller),
    panes: async (snapshot) => {
      inspected.push(...snapshot.attempts.map(({ id }) => id));
      const observed = await activeWorkerPanes(snapshot, (name) => {
        assert.equal(name, terminal.session);
        return {
          identity: state.socket,
          panes: () =>
            Promise.resolve(
              state.commands.map((terminal_command, index) => ({
                id: 20 + index,
                tab_id: terminal.tab,
                is_plugin: false,
                is_floating: false,
                is_selectable: true,
                is_suppressed: false,
                exited: false,
                terminal_command,
              })),
            ),
        };
      });
      state.observed++;
      state.afterObservation();
      return observed;
    },
    read: () =>
      Promise.resolve({
        supervisor: null,
        allocationOwner: null,
        live: true,
        projects: [],
        attempts: state.attempts,
        activeWorkers: state.attempts
          .filter(({ phase, id }) => phase === ExecutionPhase.Running && !state.dead.has(id))
          .map(({ id }) => id),
        activeReviewers: state.attempts
          .filter(({ phase, id }) => phase === ExecutionPhase.Reviewing && !state.dead.has(id))
          .map(({ id }) => id),
        usage: null,
        tokenHistory: null,
      }),
    status: (current) => supervisionStatus(current, state.attempts),
    show() {
      assert.fail("Install the test panel driver");
    },
  };
  const run = (drive: (render: () => string, input: (key: string) => void) => void) =>
    inspectSupervisionGoal(ctx, () => state.current, {
      ...adapters,
      async show(_ctx, bindings, read, refreshMs) {
        const snapshot = await read();
        const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<Adapters["show"]>>>();
        const panel = supervisionPanel(
          { terminal: { rows: 32 }, requestRender() {} },
          theme,
          bindings,
          () => Promise.resolve(snapshot),
          resolve,
          refreshMs,
        );
        try {
          await Promise.resolve();
          drive(
            () => panel.render(100).join("\n"),
            (key) => panel.handleInput?.(key),
          );
          // An inert or cancelled shortcut must not resolve with a target.
          resolve(undefined);
          return await promise;
        } finally {
          panel.dispose();
        }
      },
    });
  return { state, ctx, adapters, switches, warnings, inspected, run };
}

await test("the configured goal shortcut switches directly to the latest matching live attempt", async () => {
  const older = live("work-one");
  const current = live("work-one");
  const wrongProject = { ...live("work-one"), project: crypto.randomUUID() };
  const wrongApproval = live("work-one");
  const wrongGraph = live("work-one");
  assert.ok(wrongApproval.bead && wrongGraph.bead);
  wrongApproval.bead.metadata["studio.approval"] = "different approval";
  wrongGraph.bead.metadata["studio.graph"] = crypto.randomUUID();
  const fixture = goalFixture([
    older,
    current,
    wrongProject,
    wrongApproval,
    wrongGraph,
    live("work-root"),
    live("work-unrelated"),
    live("work-two"),
    completed("work-two"),
  ]);
  await fixture.run((render, input) => {
    assert.match(render(), /x worker pane/u);
    input("o");
    assert.match(render(), /Supervision goal/u);
    input("x");
  });
  assert.deepEqual(fixture.inspected, [current.id, current.id]);
  assert.deepEqual(fixture.switches, [[terminal.session, 21]]);
  assert.deepEqual(fixture.warnings, []);
});

await test("the goal chooser distinguishes duplicate titles by bead and role and can be cancelled", async () => {
  const fixture = goalFixture([live("work-one"), live("work-two", ExecutionPhase.Reviewing)]);
  const before = structuredClone(fixture.state.current);
  await fixture.run((render, input) => {
    input("x");
    assert.match(render(), /Choose a worker pane/u);
    assert.match(render(), /1\. Worker · work-one · Completed file/u);
    assert.match(render(), /2\. Reviewer · work-two · Completed file/u);
    assert.match(render(), /Enter switch.*Esc cancel/u);
    input("\x1b");
    assert.match(render(), /Supervision goal/u);
    input("\x1b");
  });
  assert.deepEqual(fixture.switches, []);
  assert.equal(fixture.state.observed, 1);
  assert.deepEqual(fixture.state.current, before);
  await fixture.run((_render, input) => {
    input("x");
    input("\x1b[B");
    input("\r");
  });
  assert.deepEqual(fixture.switches, [[terminal.session, 21]]);
});

await test("the goal omits the action for dead, headless, disabled or unsupported callers", async () => {
  const worker = live("work-one");
  const fixture = goalFixture([worker]);
  const noJump = (render: () => string, input: (key: string) => void) => {
    assert.doesNotMatch(render(), /worker pane/u);
    input("x");
    assert.match(render(), /Supervision goal/u);
    input("\x1b");
  };
  fixture.state.dead.add(worker.id);
  await fixture.run(noJump);
  fixture.state.dead.clear();
  fixture.state.attempts = [{ ...worker, hostTerminal: undefined }];
  await fixture.run(noJump);
  fixture.state.attempts = [worker];
  fixture.state.caller = undefined;
  await fixture.run(noJump);
  fixture.adapters.keys = () => Promise.resolve({ ...keys, workerPane: [] });
  fixture.adapters.caller = () => assert.fail("A disabled shortcut must not observe the terminal");
  await fixture.run(noJump);
  await inspectSupervisionGoal({ ...fixture.ctx, hasUI: false }, () => record, {
    ...fixture.adapters,
    keys: () => assert.fail("Headless Pi must not open the terminal UI"),
  });
  assert.deepEqual(fixture.switches, []);
  assert.deepEqual(fixture.warnings, []);
});

await test("the goal refuses changed launch, process, caller, binding and selection after display", async () => {
  for (const change of ["launch", "process", "caller", "binding", "socket", "goal", "lead session"] as const) {
    const worker = live("work-one");
    const fixture = goalFixture([worker]);
    await fixture.run((render, input) => {
      assert.match(render(), /x worker pane/u);
      if (change === "launch") {
        const replacement = live("work-one");
        fixture.state.attempts = [{ ...replacement, id: worker.id }];
        fixture.state.commands = [`studio STUDIO_LAUNCH_TOKEN=${replacement.launchToken}`];
      } else if (change === "process") fixture.state.attempts = [{ ...worker, started: "replacement start" }];
      else if (change === "caller") {
        const caller = fixture.state.caller;
        assert.ok(caller);
        fixture.state.caller = { ...caller, tab: caller.tab + 1 };
      } else if (change === "binding") fixture.state.commands = [`not-STUDIO_LAUNCH_TOKEN=${worker.launchToken}`];
      else if (change === "socket") fixture.state.socket = "replacement socket";
      else if (change === "lead session") fixture.state.session = crypto.randomUUID();
      else {
        fixture.state.afterObservation = () => {
          // Change the graph during the fresh pane observation, not just before the runtime read.
          if (fixture.state.observed === 2)
            fixture.state.current.graph = {
              root: "work-root",
              one: "new-bead",
            };
        };
      }
      input("x");
    });
    assert.deepEqual(fixture.switches, [], change);
    assert.deepEqual(fixture.warnings, ["The worker pane changed or is no longer available"], change);
  }
});
