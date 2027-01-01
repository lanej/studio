import assert from "node:assert/strict";
import { open, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { z } from "zod";
import { continueDiscovery } from "../discovery/interrogation-continuation.ts";
import { HandoffPhase, discoverySchema } from "../discovery/model.ts";
import { TaskDelivery } from "../planning/plan.ts";
import { specDraft } from "../socrates/spec.ts";
import { quote, saveJson, type Fixture, type Report } from "./local_fixture.ts";
import { latch, textDelta, toolDelta, toolNames, type Delta } from "./local_provider.ts";
import {
  READ_TOOL,
  documentReadResult,
  documentRevision,
  messageText,
  type CompletionRequest,
} from "./socrates_fixture.ts";
import type { ZellijTerminal } from "./zellij-terminal.ts";

const guidance = "Use the agreed marker. Keep all changes inside your owned path.";
const question = "Should the second worker consume the first worker's marker?";
const wait = "Wait for first.txt";
const staleBreakdown =
  "Update the work breakdown against the current frozen specification before approval";
const normalize = (text: string) => text.replace(/\s+/gu, " ");
const coverage: Record<string, string> = {
  "problem-first": "Two workers must agree which marker is authoritative.",
  interpretation: "D1 specifies which result the second worker consumes.",
  clarity: "Each task names its output file and expected contents.",
  scope: "Only first.txt, second.txt and third.txt are in scope.",
  context: "The second worker runs in its own checkout.",
  parsimony: "One predecessor edge transfers the accepted change.",
  success: "R1 requires verified output in the dependent checkout.",
  verification: "Each task has an executable check on its own output.",
  constraints: "The third worker stays on hold until explicitly released.",
  stakeholders: "The operator approves and steers the interactive workers.",
  risk: "The ownership check fences writes outside each named output.",
  "execution-readiness": "Each worker has a named file, check and admission rule.",
  harmony: "The dependency in the plan matches the operator decision D1.",
  modularity: "Each worker owns one distinct output file.",
  "policy-mechanism-separation": "D1 sets the dependency and Beads enforces readiness.",
  robustness: "The worker must pass verification and review before satisfying the dependency.",
  repair: "A lost worker pane must preserve the checkout and claim for inspection.",
  "least-surprise": "Operator guidance remains in the selected worker's pane.",
  "regression-protection": "The interactive fixture exercises dependency gating and pane loss.",
};

function dispatchSpec(resolved: boolean, ordered = false) {
  const pending = new Map<string, string>();
  if (!resolved) {
    pending.set("interpretation", "D1 still allows two sources for the second worker's marker.");
    pending.set("parsimony", "The need for a predecessor edge depends on D1.");
  }

  if (!ordered) {
    pending.set(
      "execution-readiness",
      "The second worker's start rule still needs a verified dependency.",
    );
    pending.set("harmony", "The proposed dependency must be reconciled with D1.");
  }

  return {
    objective: "Verify the interactive marker handoff.",
    scope: ["The three named marker files in disposable worktrees"],
    requirements: [
      {
        id: "R1",
        outcome: "The workers MUST produce the three agreed marker files.",
        acceptance: "Each per-task check passes and the held worker waits for release.",
      },
    ],
    decisions: [
      {
        id: "D1",
        decision: "Choose the source of the second worker's marker.",
        basis: resolved ? "decided" : "observed",
        evidence: resolved ? wait : "The task brief leaves the marker source open.",
        disposition: resolved ? "resolved" : "open",
        uncertainty: resolved ? "None" : "The answer determines the dependency edge.",
      },
      {
        id: "D2",
        decision: "All three marker files integrate locally.",
        basis: "decided",
        evidence: "The operator requested local delivery without pull requests.",
        disposition: "resolved",
        uncertainty: "None",
      },
    ],
    deliveryPolicy: { decisionId: "D2", pullRequests: "none" },
    blockingQuestions: resolved ? [] : [question],
    coverage: {
      domains: ["engineering"],
      assessments: Object.entries(coverage).map(([propertyId, reason]) => ({
        propertyId,
        status: pending.has(propertyId) ? "partial" : "satisfied",
        reason: pending.get(propertyId) ?? reason,
      })),
    },
  };
}

function dispatchPlan(ordered: boolean) {
  return {
    summary: "Exercise guarded interactive delivery",
    tasks: [
      {
        key: "first",
        title: "Write accepted marker",
        description: "Use the operator guidance to create first.txt.",
        acceptance: "first.txt contains the accepted marker.",
        owns: ["first.txt"],
        check: ["/usr/bin/grep", "-qx", "accepted marker", "first.txt"],
      },
      {
        key: "second",
        title: "Consume accepted marker",
        description: ordered
          ? "Read first.txt before writing second.txt."
          : "The marker source is pending decision D1.",
        acceptance: "second.txt reflects the accepted marker.",
        owns: ["second.txt"],
        check: ["/usr/bin/test", "-f", "second.txt"],
        ...(ordered ? { blockedBy: ["first"] } : {}),
      },
      {
        key: "held",
        title: "Hold until the target is gone",
        description: "Create third.txt when released.",
        acceptance: "third.txt is present.",
        owns: ["third.txt"],
        check: ["/usr/bin/test", "-f", "third.txt"],
        hold: true,
      },
    ].map((task) => ({
      ...task,
      requirements: ["R1"],
      assignment: { capability: "standard", reasoning: "off" },
    })),
  };
}

function discoveryResponse(request: CompletionRequest): Delta {
  const messages = request.messages;
  const reading = documentReadResult(messages);
  const last = reading === undefined ? messages.at(-1) : messages.at(-3);
  assert.ok(last);
  const revise = (id: string, name: string, draft: object) => {
    if (reading === undefined) {
      return toolDelta(`read-${id}`, READ_TOOL, {});
    }

    const kind = name === "draft_plan" ? "plan" : "specification";
    const revision = documentRevision(reading, kind);
    assert.ok(revision !== undefined, `Missing ${kind} revision: ${reading}`);
    return toolDelta(id, name, { ...draft, expectedRevision: revision });
  };
  if (last.role === "user") {
    const prompt = messageText(last);
    if (prompt.startsWith("Begin Morris discovery")) {
      return toolDelta("open-spec", "draft_specification", dispatchSpec(false));
    }

    if (prompt.startsWith("The operator froze")) {
      return textDelta("Reviewing the frozen plan.");
    }

    assert.ok(prompt.includes(staleBreakdown), prompt);
    if (prompt.startsWith(continueDiscovery)) {
      assert.equal(
        messages.filter((message) => messageText(message).startsWith(continueDiscovery)).length,
        1,
      );
      return textDelta("The automatic retry left the plan unchanged.");
    }

    assert.ok(prompt.startsWith("Resume Morris discovery for the frozen specification."), prompt);
    return revise("relink-frozen-plan", "draft_plan", dispatchPlan(true));
  }

  assert.equal(last.role, "tool");
  const result = messageText(last);
  if (last.tool_call_id === "ask-dependency") {
    assert.ok(result.includes(wait), result);
    return revise("resolved-spec", "draft_specification", dispatchSpec(true));
  }

  if (last.tool_call_id === "assess-updated-plan") {
    assert.match(result, /Properties satisfied/u);
    return textDelta("The dependency is recorded in the plan.");
  }

  assert.match(result, /Draft saved/u);
  if (last.tool_call_id === undefined) {
    throw new Error(`Unexpected fixture tool receipt: ${JSON.stringify(last)}`);
  }

  switch (last.tool_call_id) {
    case "open-spec":
      return toolDelta("provisional-plan", "draft_plan", dispatchPlan(false));
    case "provisional-plan":
      return revise("assess-provisional-plan", "draft_specification", dispatchSpec(false));
    case "assess-provisional-plan":
      return toolDelta("ask-dependency", "ask_user_question", {
        decisionId: "D1",
        question,
        options: [
          { label: wait, description: "Consume the accepted result after verification." },
          { label: "Generate independently", description: "Start both workers immediately." },
        ],
      });
    case "resolved-spec":
      return revise("updated-plan", "draft_plan", dispatchPlan(true));
    case "updated-plan":
      return revise("assess-updated-plan", "draft_specification", dispatchSpec(true, true));
    case "relink-frozen-plan":
      return textDelta("The frozen plan is ready for approval.");
    default:
      throw new Error(`Unexpected fixture tool receipt: ${JSON.stringify(last)}`);
  }
}

export class DispatchProvider {
  readonly first = latch();
  readonly releaseFirst = latch();
  readonly reviewer = latch();
  readonly releaseReviewer = latch();
  readonly second = latch();
  readonly releaseSecond = latch();

  release(): void {
    this.releaseFirst.open();
    this.releaseReviewer.open();
    this.releaseSecond.open();
  }

  async respond(request: CompletionRequest): Promise<Delta> {
    const names = toolNames(request);
    const messages = request.messages;
    const last = messages.at(-1);
    const users = messages.filter(({ role }) => role === "user").map(messageText);
    const tools = messages.filter(({ role }) => role === "tool").map(messageText);
    const prompt = users[0];
    assert.ok(prompt !== undefined);
    if (
      names.has("draft_plan") ||
      (names.size === 0 &&
        last?.role === "user" &&
        [
          "The operator froze",
          continueDiscovery,
          "Resume Morris discovery for the frozen specification.",
        ].some((prefix) => messageText(last).startsWith(prefix)))
    ) {
      return discoveryResponse(request);
    }

    assert.ok(
      ["bash", "powershell", "subagent", "task_submit_result"].every((name) => !names.has(name)),
      [...names].join(", "),
    );
    if (names.has("review_context")) {
      assert.ok(!names.has("edit") && !names.has("write"));
      if (tools.length === 0) {
        assert.match(prompt, /exitCode":0/u);
        this.reviewer.open();
        await this.releaseReviewer.wait(60000, "Fixture did not release reviewer");
        return toolDelta("read-revision", "read", { path: "first.txt" });
      }

      if (tools.length === 1) {
        assert.match(tools[0] ?? "", /accepted marker/u);

        return toolDelta("record-cold-read", "review_context", {
          behavior: "The first line of first.txt contains the marker.",
          changeSite: "Change the first line of first.txt and keep it newline-terminated.",
        });
      }

      return textDelta('{"approved":true,"summary":"Verified marker at first.txt:1"}');
    }

    assert.ok(["write", "edit", "read"].every((name) => names.has(name)));
    if (prompt.includes("Consume accepted marker")) {
      this.second.open();
      await this.releaseSecond.wait(60000, "Fixture did not release second worker");
      return textDelta('{"summary":"Worker should exit before this response"}');
    }

    assert.match(prompt, /Write accepted marker/u);
    if (tools.length === 0) {
      this.first.open();
      await this.releaseFirst.wait(60000, "Fixture did not release first worker");
      return toolDelta("try-outside-scope", "write", { path: "outside.txt", content: "refused" });
    }

    assert.equal(users.filter((message) => message === guidance).length, 1);
    if (tools.length === 1) {
      assert.match(tools[0] ?? "", /outside the accepted ownership scope/u);

      return toolDelta("write-accepted", "write", {
        path: "first.txt",
        content: "accepted marker\n",
      });
    }

    return textDelta('{"summary":"Wrote the accepted marker at first.txt:1"}');
  }
}

const issue = z.object({ id: z.string(), status: z.string() });
const supervisorStatus = z.looseObject({
  live: z.boolean(),
  attempts: z.array(
    z.looseObject({
      bead: z.object({ id: z.string() }).optional(),
      phase: z.string(),
      verification: z.object({ exitCode: z.number().nullable() }).nullable().optional(),
      review: z.unknown(),
      integration: z.string().nullable().optional(),
      check: z.array(z.string()),
    }),
  ),
});
const settingsShape = z.record(z.string(), z.unknown());
const configShape = z.looseObject({
  integrations: z.looseObject({
    zellij: z.looseObject({ enabled: z.boolean() }),
    worktrees: z.looseObject({ enabled: z.boolean() }),
  }),
  runtime: z.unknown().optional(),
});

export async function exerciseInteractiveDispatch(
  fixture: Fixture,
  terminal: ZellijTerminal,
  lead: number,
  report: Report,
  provider: DispatchProvider,
): Promise<void> {
  const { beads, repository, root, bd, scenario } = fixture.options;
  const supervision = scenario === "supervision";
  const get = async <T>(path: string, schema: z.ZodType<T>) => {
    const response = await fetch(`${beads.url}/v0/beads/${path}`, {
      headers: { "Bd-Project-Id": beads.projectId },
      signal: AbortSignal.timeout(3000),
    });
    assert.ok(response.ok, `Fixture Beads ${path}: HTTP ${String(response.status)}`);
    return schema.parse(await response.json());
  };
  const issues = async () => (await get("issues", z.object({ items: z.array(issue) }))).items;
  const config = configShape.parse(JSON.parse(await readFile(fixture.configuration, "utf8")));
  const { database } = await get("context", z.object({ database: z.string() }));
  config.runtime = {
    enabled: true,
    concurrency: 1,
    pollMs: 1000,
    projects: [
      {
        root: await realpath(repository),
        source: beads,
        base: "HEAD",
        beadsWorkspace: repository,
        beadsExecutable: bd,
        beadsDatabase: database,
      },
    ],
  };
  if (supervision) {
    config.integrations.zellij.enabled = false;
  }

  const configure = () => saveJson(fixture.configuration, config);
  await configure();
  const settings = join(fixture.agent, "settings.json");
  await saveJson(settings, {
    ...settingsShape.parse(JSON.parse(await readFile(settings, "utf8"))),
    compaction: { enabled: false },
  });
  await fixture.execute(["git", "config", "user.name", "Interactive fixture"]);
  await fixture.execute(["git", "config", "user.email", "fixture@example.invalid"]);
  await fixture.execute([bd, "--sandbox", "-C", repository, "context", "--json"]);

  const state = async () =>
    supervisorStatus.parse(
      JSON.parse((await fixture.execute([fixture.driver, "runtime", "status", "--json"])).stdout),
    );
  const typeLine = async (text: string) => {
    await terminal.send(lead, text);
    await terminal.keys(lead, 13);
  };
  const capture = async (pane = lead) => await terminal.capture(pane, { full: true });
  const frame = async (name: string) => {
    await writeFile(join(fixture.artifacts, `${name}.txt`), await terminal.capture(lead));
    await writeFile(
      join(fixture.artifacts, `${name}.ansi`),
      await terminal.capture(lead, { ansi: true }),
    );
  };
  const liveWait = async <T>(description: string, predicate: () => T | Promise<T>) =>
    await terminal.until(description, predicate, 110_000);
  const confirmReview = async (action: string, captureName?: string, confirm = true) => {
    for (let count = 0; count < 20; count += 1) {
      if ((await terminal.capture(lead)).includes(`Enter ${action}`)) {
        if (captureName !== undefined) {
          await frame(captureName);
        }

        if (confirm) {
          await terminal.keys(lead, 13);
        }

        return;
      }

      await terminal.keys(lead, 13);
      await terminal.pty.pty.pump(150);
    }
    throw new Error(`Review action ${action} did not appear\n${await capture()}`);
  };
  const path = join(fixture.state, "discoveries.sqlite");
  const discovery = () => {
    const db = new Database(path, { readonly: true });
    try {
      const rows = db.query<{ record: string }, []>("SELECT record FROM discoveries").all();
      assert.equal(rows.length, 1);
      const row = rows[0];
      assert.ok(row);
      return discoverySchema.parse(JSON.parse(row.record));
    } finally {
      db.close();
    }
  };

  const supervisorCommand = supervision
    ? [fixture.driver, "runtime", "serve"]
    : [process.execPath, "--no-env-file", join(root, "acceptance/interactive-supervisor.ts")];
  const log = await open(join(fixture.artifacts, "interactive-supervisor.log"), "w");
  try {
    const supervisor = Bun.spawn(supervisorCommand, {
      cwd: repository,
      env: fixture.env,
      stdout: log.fd,
      stderr: log.fd,
    });
    let failure: unknown;
    try {
      await terminal.until("fixture supervisor", async () => (await state()).live);
      await terminal.pty.send("\x1b");
      await terminal.pty.pty.pump(200);
      await typeLine(
        `cd ${quote(repository)} && exec ${quote(fixture.driver)} lead -- --offline --no-mcp --model openai-codex/gpt-6.1-sol`,
      );
      await terminal.until("native lead", async () => (await capture()).includes("⊛ 6.1"));
      if (supervision) {
        await typeLine("/morris --markdown Live Codex approval and supervision");
        await typeLine(
          [
            "Plan a local-only change in this disposable Git project. Produce one.txt with alpha and two.txt with beta,",
            'each in its own bead with its exact executable argv check: ["/usr/bin/grep","-qx","alpha","one.txt"]',
            'and ["/usr/bin/grep","-qx","beta","two.txt"]. Put the arrays verbatim in the controller-owned check fields.',
            "Workers have file tools only. The controller runs both executable checks, including alpha’s check",
            "before beta is admitted. The beta worker only reads one.txt, checks its text is alpha, and writes two.txt.",
            "Do not require the beta worker to execute alpha’s command or obtain new permission.",
            "The approved plan authorizes both writes. No PRs or extra deliverables.",
            "Use the native decision panel to ask whether the beta worker should first read the verified alpha file",
            "or whether the two markers should be produced independently. Give each option weighted benefits and costs,",
            "and recommend requiring alpha first so the beta worker can check it before writing.",
            "After I answer, settle the specification and draft the approved dependency as an explicit graph edge.",
            "Use bead titles Write alpha marker and Write beta marker.",
            "Save two requirements with the outcomes Produce the alpha marker and Produce the beta marker after checking alpha.",
            "Keep the readable scope, requirements, decision and bead descriptions concise.",
            "Keep command syntax in the check fields only. Map the corresponding requirement to each bead,",
            "and mention reading one.txt in the beta bead description.",
          ].join(" "),
        );
        await liveWait("the Codex model's native decision panel", async () =>
          (await capture()).includes("╭─ Decision"),
        );
        await frame("01-socrates-decision");
        const prompt = discovery().specification?.exchange?.prompt;
        assert.ok(
          prompt?.recommendation &&
            prompt.options.every(({ tradeoffs }) => tradeoffs !== undefined),
        );
        assert.deepEqual(await issues(), [], "Beads changed while the decision was open");
        const recommended = prompt.options.findIndex(
          ({ label }) => label === prompt.recommendation?.option,
        );
        assert.ok(recommended >= 0, "The recommendation must name a listed option");
        for (let count = 0; count < recommended; count += 1) {
          await terminal.keys(lead, 106);
        }
        await frame("02-model-recommendation");
        await terminal.keys(lead, 13);
        await liveWait("review of the execution plan", async () =>
          (await terminal.capture(lead)).includes("▸ Overview"),
        );
        assert.deepEqual(await issues(), [], "Beads changed before the operator approved the plan");
        const proposal = discovery();
        const tasks = new Map(
          proposal.leadPlan.draft?.tasks.map((task) => [JSON.stringify(task.check), task]),
        );
        const alpha = tasks.get(JSON.stringify(["/usr/bin/grep", "-qx", "alpha", "one.txt"]));
        const beta = tasks.get(JSON.stringify(["/usr/bin/grep", "-qx", "beta", "two.txt"]));
        assert.equal(tasks.size, 2);
        assert.ok(alpha && beta);
        assert.deepEqual(alpha.blockedBy, []);
        assert.deepEqual(beta.blockedBy, [alpha.key]);
        assert.match(beta.description, /one\.txt/u);
        assert.ok(alpha.requirements.length > 0 && beta.requirements.length > 0);
        assert.notDeepEqual(alpha.requirements, beta.requirements);
        const requirements = new Map(
          proposal.specification?.draft?.requirements.map(({ id, outcome }) => [id, outcome]),
        );
        const overview = normalize(await terminal.capture(lead));
        assert.ok(overview.includes(`After ${alpha.title}`), overview);
        for (const task of [alpha, beta]) {
          for (const id of task.requirements) {
            assert.ok(overview.includes(`${id} ${String(requirements.get(id))}`), overview);
          }
        }
        await frame("03-reviewed-graph");
        await confirmReview("to review specification");
        await liveWait("the specification tab", async () =>
          (await terminal.capture(lead)).includes("▸ Specification"),
        );
        await frame("04-reviewed-specification");
        await confirmReview("to review bead details");
        await liveWait("the bead details tab", async () =>
          (await terminal.capture(lead)).includes("▸ Bead details"),
        );
        await frame("05-reviewed-bead-details");
        await confirmReview("to approve and queue work", "06-plan-approval", false);
        assert.deepEqual(await issues(), [], "Review navigation queued beads before approval");
        await terminal.keys(lead, 13);
        await terminal.until(
          "confirmed handoff",
          () => discovery().handoff?.phase === HandoffPhase.Complete,
        );
        const approvedGraph = discovery().graph;
        assert.ok(approvedGraph?.["root"] !== undefined);
        assert.equal(Object.keys(approvedGraph).length, 3);
        assert.deepEqual(
          new Set((await issues()).map(({ id }) => id)),
          new Set(Object.values(approvedGraph)),
        );
        await frame("07-confirmed-handoff");
        report.interactive_dispatch = { approvedGraph, handoff: "confirmed" };
        await typeLine("/goal");
        await liveWait("the open supervision view before completion", async () => {
          const viewport = (await terminal.capture(lead)).split("╭─ Supervision goal")[1] ?? "";
          return viewport.includes(beta.title) && /[01]\/2 verified/u.test(viewport);
        });
        await frame("08-supervising");
        await liveWait(
          "automatic supervision turn",
          () =>
            discovery().handoff?.supervision?.dispatched.filter((item) => item === "approved")
              .length === 1,
        );
        const ids = new Set(
          Object.values(approvedGraph).filter((id) => id !== approvedGraph["root"]),
        );
        const attempts = await liveWait("both runtime attempts complete", async () => {
          const selected = new Map(
            (await state()).attempts.flatMap((attempt) =>
              attempt.bead && ids.has(attempt.bead.id) ? [[attempt.bead.id, attempt] as const] : [],
            ),
          );

          return selected.size === ids.size &&
            [...selected.values()].every(({ phase }) => phase === "complete")
            ? selected
            : undefined;
        });
        assert.ok(attempts);
        for (const attempt of attempts.values()) {
          assert.ok(
            attempt.verification?.exitCode === 0 &&
              typeof attempt.review === "object" &&
              attempt.review !== null &&
              typeof attempt.integration === "string",
          );
          const [, , expected, file] = attempt.check;
          assert.equal(
            (await fixture.execute(["git", "show", `${attempt.integration}:${String(file)}`]))
              .stdout,
            `${String(expected)}\n`,
          );
        }
        const alphaId = approvedGraph[alpha.key];
        const betaId = approvedGraph[beta.key];
        assert.ok(alphaId !== undefined && betaId !== undefined);
        const alphaHead = attempts.get(alphaId)?.integration;
        const betaHead = attempts.get(betaId)?.integration;
        assert.ok(typeof alphaHead === "string" && typeof betaHead === "string");
        await fixture.execute(["git", "merge-base", "--is-ancestor", alphaHead, betaHead]);
        assert.equal(
          (await fixture.execute(["git", "show", `${betaHead}:one.txt`])).stdout,
          "alpha\n",
        );
        for (const id of ids) {
          assert.deepEqual(await get(`issues/${id}`, issue), { id, status: "closed" });
        }
        await liveWait("the lead receives verified completion with the monitor open", async () =>
          (await capture()).includes("Studio supervision · Complete"),
        );
        await liveWait("completed goal status", async () => {
          const screen = await terminal.capture(lead);

          return [
            "Supervision goal · Complete",
            "2/2 verified",
            "Reviewed and integrated",
            "Root bead",
          ].every((text) => screen.includes(text));
        });
        const screen = await terminal.capture(lead);
        assert.ok(
          screen.includes(alphaHead.slice(0, 8)) && screen.includes(betaHead.slice(0, 8)),
          screen,
        );
        await frame("09-complete");
        Object.assign(report.interactive_dispatch, {
          completedBeads: [...ids].sort(),
          verifiedDependency: [alphaId, betaId],
        });
      } else {
        await typeLine("/morris --markdown Interactive markers, local integration only");
        await terminal.until("operator decision opens", async () => {
          const screen = await capture();
          return screen.includes(wait) && screen.includes("Generate independently");
        });
        const provisional = discovery();
        assert.equal(provisional.specification?.status, "interrogating");
        const draft = specDraft.parse(provisional.specification.draft);
        assert.deepEqual(
          new Set(draft.coverage?.assessments.map(({ propertyId }) => propertyId)),
          new Set(Object.keys(coverage)),
        );
        assert.deepEqual(provisional.leadPlan.draft?.tasks[1]?.blockedBy, []);
        assert.deepEqual(draft.deliveryPolicy, { decisionId: "D2", pullRequests: "none" });
        assert.ok(
          provisional.leadPlan.draft.tasks.every(({ delivery }) => delivery === TaskDelivery.Local),
        );
        assert.deepEqual(await issues(), []);
        config.integrations.worktrees.enabled = false;
        await configure();
        await terminal.keys(lead, 13);
        await terminal.until("operator decision incorporated", async () =>
          (await capture()).includes("The dependency is recorded in the plan."),
        );
        assert.deepEqual(discovery().leadPlan.draft?.tasks[1]?.blockedBy, ["first"]);
        await terminal.until("operator reviews specification", async () =>
          (await capture()).includes("Freeze specification"),
        );
        config.integrations.worktrees.enabled = true;
        await configure();
        const db = new Database(path);
        try {
          db.run(
            "UPDATE discoveries SET record = json_set(record, '$.planSpecificationRevision', 'fixture-stale')",
          );
        } finally {
          db.close();
        }
        await confirmReview("freeze spec");
        await terminal.until("one automatic retry reports the retained blocker", async () => {
          const screen = normalize(await capture());

          return (
            screen.includes("The automatic retry left the plan unchanged.") &&
            screen.includes(staleBreakdown)
          );
        });
        assert.equal(discovery().planSpecificationRevision, "fixture-stale");
        assert.deepEqual(await issues(), []);
        await typeLine("/morris");
        await terminal.until("frozen plan reconciled", () => {
          const revision = discovery().planSpecificationRevision;
          return revision !== undefined && revision !== "fixture-stale";
        });
        assert.equal(discovery().specification?.status, "frozen");
        await terminal.until(
          "automatic review displays detached worker session placement",
          async () => normalize(await capture()).includes("Studio-owned Zellij worker session"),
        );
        await writeFile(
          join(fixture.artifacts, "interactive-approval.ansi"),
          await terminal.capture(lead, { ansi: true }),
        );
        assert.deepEqual(await issues(), []);
        config.integrations.zellij.enabled = false;
        await configure();
        await confirmReview("to create tasks and implement");
        await terminal.until("approval redraws the new placement", async () =>
          normalize(await capture()).includes("Headless (Zellij disabled)"),
        );
        assert.equal(discovery().handoff, undefined);
        assert.deepEqual(await issues(), []);
        await terminal.keys(lead, 27);
        await terminal.until(
          "review cancelled",
          async () => !normalize(await capture()).includes("Headless (Zellij disabled)"),
        );
        assert.deepEqual(await issues(), []);
        await typeLine("/plan-approve interactive");
        await terminal.until("retired mode is rejected", async () =>
          (await capture()).includes("Use /plan-approve without a"),
        );
        report.interactive_dispatch = {
          retiredModeRejected: true,
          cancelledReviewCreatedNoTasks: true,
          frozenPlanResumed: true,
          placementChangeRequiredReview: true,
        };
      }
    } catch (error) {
      failure = error;
      try {
        for (const { id } of await terminal.terminals()) {
          await writeFile(join(fixture.artifacts, `pane-${String(id)}.txt`), await capture(id));
        }
        await saveJson(join(fixture.artifacts, "runtime-status.json"), await state());
      } catch (captureError) {
        console.error("Could not collect interactive dispatch failure evidence", captureError);
      }
    } finally {
      provider.release();
      try {
        if (supervisor.exitCode === null) {
          supervisor.kill("SIGTERM");
        }

        const waitForExit = async (ms: number) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            return await Promise.race([
              supervisor.exited.then(() => true),
              new Promise<boolean>((resolve) => {
                timer = setTimeout(() => {
                  resolve(false);
                }, ms);
              }),
            ]);
          } finally {
            clearTimeout(timer);
          }
        };
        if (!(await waitForExit(10_000))) {
          supervisor.kill("SIGKILL");
          assert.ok(await waitForExit(5000), "Could not confirm fixture supervisor exit");
        }
      } catch (error) {
        fixture.cleanupUncertain = true;
        if (failure === undefined) {
          failure = error;
        } else {
          console.error("Could not stop the owned fixture supervisor", error);
        }
      }
    }
    if (failure !== undefined) {
      throw failure instanceof Error
        ? failure
        : new Error("Native acceptance failed", { cause: failure });
    }
  } finally {
    await log.close();
  }
}
