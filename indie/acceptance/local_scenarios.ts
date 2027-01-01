import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { SchedulerService } from "../generated/publisher/scheduler_pb.ts";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { Attempts, Phase } from "../execution/interactive-attempts.ts";
import { Discoveries } from "../discovery/store.ts";
import { LeadMode, TaskDelivery, draftSchema, reviseDelivery } from "../planning/plan.ts";
import sageUI from "../resources/sage-terminal-ui.json" with { type: "json" };
import {
  coveragePropertyCatalog,
  coverageToken,
  specificationToken,
} from "../socrates/assessment.ts";
import { SpecStatus, specDraft } from "../socrates/spec.ts";
import {
  beneath,
  quote,
  saveJson,
  shell,
  type Fixture,
  type Report,
  type TaskSnapshot,
} from "./local_fixture.ts";
import {
  admittedModel,
  managedAcceptance,
  managedAmendment,
  type LocalProvider,
} from "./local_provider.ts";
import { ARCHIVE, RECEIPT } from "./socrates_fixture.ts";
import { taskPanelSession } from "./task_panel_session.ts";
import type { ZellijTerminal } from "./zellij-terminal.ts";

const normalize = (text: string) => text.replace(/\s+/gu, " ");
const escapeCode = "\x1b";
const bell = "\x07";

type WorkerScenario = "accepted" | "failed-check" | "changed-brief";

export type LocalScenario =
  | WorkerScenario
  | "lead-plan"
  | "lead-plan-refinement"
  | "socrates"
  | "socrates-ready";

interface Case {
  fixture: Fixture;
  terminal: ZellijTerminal;
  scenario: LocalScenario;
  launcher: number;
  bead: string;
  pane: number;
  before: TaskSnapshot;
  start: string;
}

export async function launch(
  fixture: Fixture,
  terminal: ZellijTerminal,
  launcher: number,
  tab: number,
  scenario: LocalScenario,
): Promise<Case> {
  const { work, repository, bd } = fixture.options;
  const created = await fixture.execute([
    bd,
    "--sandbox",
    "create",
    "--title",
    `Native Pi ${scenario}`,
    "--description",
    "Original bounded acceptance brief",
    "--type",
    "task",
    "--json",
    "--acceptance",
    "The agreed verifier must pass and preserve the accepted Git state",
  ]);
  const { id: bead } = z.object({ id: z.string() }).parse(JSON.parse(created.stdout));
  const exit = join(work, `${scenario}.exit`);
  const verifier = [
    "/bin/sh",
    "-c",
    `printf 'native-check-evidence\\n'; exit ${String(scenario === "failed-check" ? 7 : 0)}`,
  ];
  const worker =
    scenario === "accepted" || scenario === "failed-check" || scenario === "changed-brief";
  const start = shell([
    fixture.driver,
    "start",
    bead,
    ...(worker ? ["--worker"] : []),
    ...(scenario === "accepted" ? ["--tab-id", String(tab)] : []),
    "--",
    ...verifier,
  ]);
  assert.ok(
    (await terminal.terminals()).some(({ id }) => id === launcher),
    "Owned launcher disappeared",
  );
  await terminal.send(
    launcher,
    `cd ${quote(repository)} && ${start}; printf '%s' $? > ${quote(exit)}\r`,
  );
  try {
    await terminal.until("start dispatch completes", () => existsSync(exit));
  } catch (error) {
    const panes: Record<number, string> = {};
    for (const { id } of await terminal.terminals()) {
      panes[id] = await terminal.capture(id, { full: true });
    }
    throw new Error(`Worker dispatch timed out. Pane output: ${JSON.stringify(panes)}`, {
      cause: error,
    });
  }
  assert.equal(await readFile(exit, "utf8"), "0", await terminal.capture(launcher, { full: true }));
  assert.ok(
    (await terminal.terminals()).some(({ id, is_focused }) => id === launcher && is_focused),
  );
  const before = await fixture.fresh(bead);
  assert.equal(before.attempt.phase, "running");
  assert.equal(before.attempt.session, fixture.name);
  const { checkout, pane } = before.attempt;
  assert.ok(checkout && pane !== null && pane !== launcher);
  assert.ok(beneath(await realpath(checkout.path), join(await realpath(repository), ".worktrees")));
  fixture.allocations.push(checkout);
  return { fixture, terminal, scenario, launcher, pane, bead, before, start };
}

const snapshot = async (item: Case) => await item.fixture.fresh(item.bead);
const capture = async (item: Case, pane = item.pane) =>
  await item.terminal.capture(pane, { full: true });
const spec = async (item: Case) => (await snapshot(item)).attempt.specification;

async function exitPi(item: Case, description: string, pane = item.pane) {
  await item.terminal.keys(pane, 4);
  await item.terminal.until(description, async () =>
    (await item.terminal.terminals()).every(({ id, exited }) => id !== pane || exited),
  );
}

async function workerReuse(item: Case, report: Report): Promise<void> {
  const { terminal, pane, launcher, fixture, before, bead, start } = item;
  const { work, root, repository, beads } = fixture.options;
  const session = await taskPanelSession(repository, fixture.env, beads, bead);
  const browser = shell([
    join(root, "scripts/pi"),
    "--offline",
    "--session",
    session,
    "--no-mcp",
    "--extension",
    join(root, "extension.ts"),
    "--model",
    "openai-codex/gpt-6.1-sol",
  ]);
  await terminal.send(launcher, `${browser}\r`);
  await terminal.until("task browser Pi starts", async () =>
    (await capture(item, launcher)).includes("clear/exit"),
  );
  const style = new RegExp(`${escapeCode}\\[[0-9;]*m`, "u");
  const styles = new RegExp(style.source, "gu");
  for (const [executable, argument, marker] of [
    ["sed", "1,3p", "sedMarker"],
    ["rg", "--with-filename", "rgMarker"],
  ] as const) {
    await terminal.send(launcher, `HL_FIXTURE_${executable.toUpperCase()}\r`);
    const ansi = await terminal.until(`${executable} emits syntax colors`, async () => {
      const screen = await terminal.capture(launcher, { full: true, ansi: true });
      const lines = screen.split("\n");
      const commandColored = lines.some((line) => {
        const start = line.indexOf(executable);
        const flag = line.indexOf("-n", start);
        const operand = line.indexOf(argument, flag);

        return (
          start >= 0 &&
          flag >= 0 &&
          operand >= 0 &&
          line.replace(styles, "").includes(" -n ") &&
          style.test(line.slice(start, flag)) &&
          style.test(line.slice(flag, operand))
        );
      });

      return commandColored &&
        lines.some((line) => {
          const start = line.indexOf("const");
          const end = line.indexOf(marker, start);
          return start >= 0 && end >= 0 && style.test(line.slice(start, end + marker.length));
        })
        ? screen
        : "";
    });
    await writeFile(join(fixture.artifacts, `${executable}-highlighted.ansi`), ansi);
  }
  await terminal.send(launcher, "/tasks\r");
  await terminal.until("task tree selects the accepted worker", async () =>
    (await capture(item, launcher))
      .split("\n")
      .some(
        (line) =>
          line.includes(sageUI.symbols["ui.selection"]) && line.includes("Native Pi accepted"),
      ),
  );
  await terminal.keys(launcher, 27, 91, 67);
  await terminal.until("task tree focuses the managed worker", async () =>
    (await terminal.terminals()).some(({ id, is_focused }) => id === pane && is_focused),
  );
  await terminal.keys(launcher, 4);
  await terminal.until("launcher shell returns", async () =>
    (await terminal.capture(launcher)).includes("local-run-ready>"),
  );
  report.registered_process = (
    await fixture.execute(["ps", "-p", String(before.attempt.pid), "-o", "command="])
  ).stdout.trim();
  const registered = (await terminal.paneListing()).find(({ id }) => id === pane);
  assert.ok(registered);
  report.registered_pane = registered;
  await terminal.focus(launcher);
  const exit = join(work, "repeated-start.exit");
  await terminal.send(launcher, `${start}; printf '%s' $? > ${quote(exit)}\r`);
  await terminal.until("identical start focuses existing worker", () => existsSync(exit));
  assert.equal(await readFile(exit, "utf8"), "0", await capture(item, launcher));
  const repeated = await snapshot(item);
  for (const field of ["id", "checkout", "pane", "pid", "transcript", "zellijSocket"] as const) {
    assert.deepEqual(repeated.attempt[field], before.attempt[field], field);
  }
  assert.ok((await terminal.terminals()).some(({ id, is_focused }) => id === pane && is_focused));
  const inventory = z
    .object({ result: z.object({ tasks: z.array(z.unknown()) }) })
    .parse(JSON.parse((await fixture.execute([fixture.manager, "status", "--json"])).stdout));
  assert.equal(inventory.result.tasks.length, 1);
  await terminal.send(pane, "/studio-profile\r");
  await terminal.until("managed Pi refuses the lead profile command", async () =>
    (await capture(item)).includes("Managed tasks retain their admitted model"),
  );
  await terminal.send(pane, "/model alternate-fixture/different-model\r");
  await terminal.until("managed Pi refuses the alternate route", async () =>
    (await capture(item)).includes("Managed Pi requires its admitted model"),
  );
}

async function workerSubmission(
  item: Case,
  scenario: WorkerScenario,
  provider: LocalProvider,
  report: Report,
) {
  const { terminal, pane, bead, fixture } = item;
  await terminal.until("the admitted provider responded", async () =>
    (await capture(item)).includes("ACK_ACCEPTED_CONTEXT"),
  );
  if (scenario === "accepted") {
    await workerReuse(item, report);
  }

  const tag = scenario.replaceAll("-", "_");
  const guidance = `GUIDANCE_${tag} for accepted bead ${bead}`;
  await terminal.send(pane, `${guidance}\r`);
  await terminal.until("Pi responds to guidance in its original pane", async () =>
    (await capture(item)).includes(`ACK_GUIDANCE_${tag}`),
  );
  const observed = JSON.stringify(provider.requests);
  assert.ok(
    [bead, "Original bounded acceptance brief", guidance].every((expected) =>
      observed.includes(expected),
    ),
    observed,
  );
  if (scenario === "changed-brief") {
    await fixture.updateBead(
      bead,
      "--description",
      "Changed acceptance scope while Pi owns the old brief",
    );
  }

  await terminal.send(
    pane,
    scenario === "accepted"
      ? "SUBMIT_WITH_TOOL_accepted\r"
      : `/task-submit Acceptance ${scenario} evidence\r`,
  );
  await terminal.until(
    "submission persisted",
    async () => !["running", "checking"].includes((await snapshot(item)).attempt.phase),
  );
  const submitted = await snapshot(item);
  const expected = {
    accepted: "closed",
    "failed-check": "check_failed",
    "changed-brief": "needs_review",
  }[scenario];
  assert.equal(submitted.projectId, fixture.options.beads.projectId);
  assert.equal(submitted.task.id, bead);
  assert.equal(submitted.attempt.bead.id, bead);
  assert.equal(submitted.attempt.phase, expected);
  assert.equal(submitted.task.status === "closed", scenario === "accepted");
  const verification = submitted.attempt.verification;
  if (scenario === "changed-brief") {
    assert.match(submitted.attempt.message, /brief|revision|changed/iu);
    assert.notEqual(submitted.task.description, submitted.attempt.bead.description);
  } else {
    assert.ok(verification);
    assert.equal(verification.exitCode, scenario === "failed-check" ? 7 : 0);
    assert.match(verification.output, /native-check-evidence/u);
    assert.ok(verification.gitHead.length > 0);
  }

  if (scenario === "accepted") {
    assert.deepEqual(submitted.task.metadata["pi.result"], verification);
    assert.equal(submitted.task.metadata["pi.result_attempt"], submitted.attempt.id);
    await terminal.until("Pi receives native tool result", async () =>
      (await capture(item)).includes("ACK_TOOL_SUBMITTED"),
    );
  } else {
    assert.equal(submitted.task.metadata["pi.result"], undefined);
  }

  await writeFile(join(fixture.artifacts, `${scenario}.screen.txt`), await capture(item));
  await writeFile(
    join(fixture.artifacts, `${scenario}.screen.ansi`),
    await terminal.capture(pane, { full: true, ansi: true }),
  );
  await exitPi(item, "Pi exit");
  const after = await snapshot(item);
  assert.deepEqual(after.attempt.verification, verification);
  assert.equal(after.attempt.phase, expected);
  if (scenario === "failed-check") {
    const exit = join(fixture.options.work, "stale-start.exit");
    await terminal.send(item.launcher, `${item.start}; printf '%s' $? > ${quote(exit)}\r`);
    await terminal.until("exited worker rejects refocus", () => existsSync(exit));
    assert.notEqual(await readFile(exit, "utf8"), "0", await capture(item, item.launcher));
    assert.match(
      await capture(item, item.launcher),
      /registered Pi process or pane has exited or changed/u,
    );
    assert.deepEqual((await snapshot(item)).attempt, after.attempt);
  }

  return after;
}

async function waitForLead(item: Case): Promise<void> {
  const { terminal, bead, pane } = item;
  await terminal.until(
    "read-only lead drafts plan",
    async () => (await snapshot(item)).attempt.leadPlan?.draft != null,
  );
  assert.equal((await snapshot(item)).task.metadata["pi.plan"], undefined);
  await terminal.until("lead footer groups the bead, mode and model", async () =>
    (await capture(item))
      .split("\n")
      .some(
        (line) =>
          [bead, "◇", "▣", "⊛ 6.1 \uE30D"].every((value) => line.includes(value)) &&
          !line.includes("personal"),
      ),
  );
  await terminal.until("footer observes the linked worktree", async () =>
    (await capture(item))
      .split("\n")
      .some((line) => line.includes("▣ ") && line.includes("⊛ 6.1 \uE30D")),
  );
  await terminal.focus(pane);
}

function decisionBody(screen: string): string {
  const body: string[] = [];
  let left = -1;
  let right = -1;
  for (const row of screen.split("\n")) {
    const border = row.indexOf("╭─ Decision");
    if (border >= 0) {
      left = border;
      right = row.indexOf("╮", left);
    } else if (left >= 0 && right >= 0) {
      if (row[left] === "╰") {
        break;
      }

      body.push(row.slice(left + 1, right));
    }
  }
  return normalize(body.join(" "));
}

async function exerciseSelector(item: Case): Promise<void> {
  const { terminal, pane, fixture } = item;
  const view = async () => await terminal.capture(pane);
  const shows = async (...values: string[]) => {
    const screen = await view();
    return values.every((value) => screen.includes(value));
  };
  const send = (value: string) => terminal.send(pane, value);
  await terminal.until("focused choice shows its explanation", async () =>
    decisionBody(await view()).includes("Retry in the same checkout"),
  );
  await send("j");
  await terminal.until(
    "j moves focus and updates the explanation",
    async () =>
      (await shows("→ Remove it")) &&
      decisionBody(await view()).includes("Recover from the saved transcript"),
  );
  assert.equal((await spec(item))?.exchange?.answer, undefined);
  await send("k");
  await terminal.until(
    "k restores the first choice and explanation",
    async () =>
      (await shows(`→ ${ARCHIVE.answer}`)) &&
      decisionBody(await view()).includes("Retry in the same checkout"),
  );
  await send("l");
  await terminal.until("choice details open with question context", async () =>
    decisionBody(await view()).includes("Publisher has confirmed the merge"),
  );
  await send("\r");
  assert.equal((await spec(item))?.exchange?.answer, undefined);
  const markers = new Set([
    "Keeping the checkout preserves",
    "Run archive --retry",
    "retention check",
    "Recovery procedure",
    "Archive report",
    "Fixture source · README.md:1",
    "The retry fixture exited with status 7.",
  ]);
  for (let count = 0; markers.size !== 0 && count < 55; count += 1) {
    const page = decisionBody(await view());
    await terminal.pty.pty.pump(50);
    for (const marker of markers) {
      if (page.includes(marker)) {
        markers.delete(marker);
      }
    }
    if (page.includes("Run archive --retry")) {
      assert.doesNotMatch(page, /`archive --retry`|https:\/\/example\.com\/retention/u);
      await writeFile(
        join(fixture.artifacts, "socrates-details.ansi"),
        await terminal.capture(pane, { ansi: true }),
      );
    }

    assert.ok(!page.includes("**the exact worktree**"));
    if (markers.size !== 0) {
      await send("j");
    }
  }
  assert.deepEqual([...markers], [], await view());
  await send("h");
  await terminal.until(
    "h restores the original focused choice",
    async () => await shows(`→ ${ARCHIVE.answer}`),
  );
  await send(";");
  await terminal.until(
    "hints appear beside all three choices",
    async () => await shows("a Keep the checkout", "s Remove it", "d Type an answer"),
  );
  const hints = await view();
  assert.ok(
    ["j/k move", "Type hint to jump", "l details"].every((label) => !hints.includes(label)),
  );
  await writeFile(join(fixture.artifacts, "socrates-hints.txt"), hints);
  await writeFile(
    join(fixture.artifacts, "socrates-hints.ansi"),
    await terminal.capture(pane, { ansi: true }),
  );
  await terminal.keys(pane, 27);
  await terminal.until(
    "Escape exits hint mode without dismissing the question",
    async () => (await shows(`→ ${ARCHIVE.answer}`)) && !(await shows("d Type an answer")),
  );
  await send(";");
  await terminal.until("hint mode reopens", async () => await shows("d Type an answer"));
  await send("d");
  await terminal.until(
    "completed hint jumps to free text",
    async () => await shows("→ Type an answer"),
  );
  assert.equal((await spec(item))?.exchange?.answer, undefined);
  await send("\r");
  await terminal.until(
    "Enter opens the free-text editor",
    async () => await shows("submit", "Publisher has confirmed the merge"),
  );
}

async function exerciseExchange(item: Case): Promise<void> {
  const { fixture, terminal, pane, bead } = item;
  const view = () => terminal.capture(pane);
  const send = (text: string) => terminal.send(pane, `${text}\r`);
  const exchange = async () => (await spec(item))?.exchange;
  await terminal.until("Morris stops after saving the open decision", async () => {
    const draft = (await spec(item))?.draft;

    return (
      draft?.blockingQuestions.length === 1 &&
      draft.blockingQuestions[0] === ARCHIVE.question &&
      (await view()).includes("ACK_TOOL_SUBMITTED")
    );
  });
  assert.equal(await exchange(), undefined);
  await send("/morris");
  await terminal.until(
    "Morris choice dialog",
    async () =>
      decisionBody(await view()).includes(ARCHIVE.question) &&
      (await view()).includes(ARCHIVE.answer),
  );
  const first = await exchange();
  assert.equal(first?.prompt.decisionId, ARCHIVE.id);
  assert.equal(first.answer, undefined);
  await writeFile(join(fixture.artifacts, "socrates-question.txt"), await view());
  await writeFile(
    join(fixture.artifacts, "socrates-question.ansi"),
    await terminal.capture(pane, { ansi: true }),
  );
  await exerciseSelector(item);
  await terminal.keys(pane, 27);
  await terminal.until("question stays open after Escape", async () =>
    (await capture(item)).includes("Question remains open"),
  );
  assert.deepEqual(await exchange(), first);
  await saveJson(join(fixture.artifacts, "socrates-question-after-escape.json"), await exchange());
  await send("/spec-freeze");
  await terminal.until(
    "open question blocks freeze",
    async () =>
      normalize(await view()).includes("Continue /morris before freezing") &&
      (await view()).includes("Execution Readiness · open"),
  );
  assert.equal((await spec(item))?.status, "interrogating");
  assert.equal((await spec(item))?.approvalAt, undefined);
  assert.deepEqual(await exchange(), first);
  await send("/morris");
  await terminal.until("same original choice reopened", async () =>
    (await view()).includes(ARCHIVE.answer),
  );
  await terminal.send(pane, "j");
  await terminal.until("next choice retains focus until a hint jumps", async () =>
    (await view()).includes("→ Remove it"),
  );
  await terminal.send(pane, ";");
  await terminal.until("first choice has a visible hint", async () =>
    (await view()).includes("a Keep the checkout"),
  );
  await terminal.send(pane, "a");
  await terminal.until("preset jump restores focus without submitting", async () =>
    (await view()).includes(`→ ${ARCHIVE.answer}`),
  );
  assert.equal((await exchange())?.answer, undefined);
  await send("");
  await terminal.until("selected answer persisted without applying it", async () => {
    const answer = (await exchange())?.answer;

    return (
      answer?.kind === "option" &&
      answer.text === ARCHIVE.answer &&
      (await view()).includes("ACK_ACCEPTED_CONTEXT")
    );
  });
  await send("/morris");
  await terminal.until("free-text question follows recovered answer", async () => {
    const screen = await view();

    return (
      [RECEIPT.question, "operator needs to know", "Receipt instructions"].every((text) =>
        screen.includes(text),
      ) && (await exchange())?.prompt.decisionId === RECEIPT.id
    );
  });
  await fixture.updateBead(bead, "--acceptance", "Verify the revised Morris receipt");
  await send("An answer against the old brief.");
  await terminal.until("stale answer is rejected", async () =>
    normalize(await capture(item)).includes("accepted brief, revision or owner changed"),
  );
  const stale = await spec(item);
  assert.ok(stale?.exchange && stale.exchange.answer === undefined);
  await saveJson(join(fixture.artifacts, "socrates-stale-answer-refusal.json"), stale);
  await send("/plan-refresh");
  await terminal.until(
    "free-text question reevaluated against new revision",
    async () =>
      (await view()).includes(RECEIPT.question) &&
      (await spec(item))?.acceptedRevision !== stale.acceptedRevision &&
      (await exchange())?.prompt.decisionId === RECEIPT.id,
  );
  await send(RECEIPT.answer);
  await terminal.until("typed answer incorporated into the draft", async () => {
    const current = await spec(item);

    return (
      current?.exchange === undefined &&
      current?.draft?.blockingQuestions.length === 0 &&
      current.draft.decisions.at(-1)?.evidence === RECEIPT.answer
    );
  });
  const checkout = item.before.attempt.checkout;
  assert.ok(checkout);
  const checkoutUrl = `${pathToFileURL(join(await realpath(checkout.path), "README.md")).href}#L1`;
  const linkSequence = new RegExp(
    `${escapeCode}\\]8;[^;]*;([^${bell}${escapeCode}]*)(?:${bell}|${escapeCode}\\\\)`,
    "gu",
  );
  const links = Array.from(
    terminal.pty.output.toString().matchAll(linkSequence),
    (match) => match[1],
  );
  for (const url of [
    checkoutUrl,
    "https://example.com/recovery",
    "https://example.com/retention",
    "https://github.com/fixture/repo/issues/7",
    "https://github.com/fixture/repo/issues/8",
    "https://github.com/fixture/repo/issues/9",
  ]) {
    assert.ok(links.includes(url), `Missing OSC 8 link for ${url}`);
  }
}

async function freezeSpecification(item: Case, interview: boolean): Promise<void> {
  const { terminal, pane, bead, fixture } = item;
  await terminal.send(pane, "/morris\r");
  if (interview) {
    await exerciseExchange(item);
  } else {
    await terminal.until(
      "complete brief reaches a draft without a question",
      async () => (await spec(item))?.draft?.blockingQuestions.length === 0,
    );
    assert.equal((await spec(item))?.exchange, undefined);
  }

  assert.equal((await snapshot(item)).task.metadata["pi.plan"], undefined);
  await terminal.send(pane, "/spec-freeze\r");
  await terminal.until("specification review opens", async () =>
    (await capture(item)).includes(`Freeze specification for ${bead}`),
  );
  await terminal.send(pane, "\t");
  await terminal.until("property evidence opens separately", async () => {
    const screen = await capture(item);
    return screen.includes("Property assessments") && screen.includes("Tab summary");
  });
  await terminal.send(pane, "\r");
  assert.equal((await spec(item))?.status, "interrogating");
  assert.equal((await spec(item))?.approvalAt, undefined);
  assert.match(await capture(item), /Tab summary/u);
  await terminal.send(pane, "\t");
  await terminal.until("freeze summary returns", async () =>
    (await capture(item)).includes("Tab property evidence"),
  );
  for (
    let count = 0;
    count < 200 && !(await terminal.capture(pane)).includes("Enter freeze spec");
    count += 1
  ) {
    await terminal.send(pane, "j");
  }
  assert.match(await terminal.capture(pane), /Enter freeze spec/u);
  assert.equal((await spec(item))?.status, "interrogating");
  assert.equal((await spec(item))?.approvalAt, undefined);
  await writeFile(
    join(fixture.artifacts, "socrates-freeze-review.txt"),
    await terminal.capture(pane),
  );
  await writeFile(
    join(fixture.artifacts, "socrates-freeze-review.ansi"),
    await terminal.capture(pane, { ansi: true }),
  );
  await saveJson(
    join(fixture.artifacts, "socrates-freeze-review-geometry.json"),
    (await terminal.paneListing()).find(({ id }) => id === pane),
  );
  await terminal.send(pane, "\r");
  await terminal.until("frozen specification has a plan", async () => {
    const { attempt } = await snapshot(item);
    return attempt.specification?.status === SpecStatus.Frozen && attempt.leadPlan?.draft != null;
  });
  const frozen = await snapshot(item);
  assert.equal(frozen.attempt.leadPlan?.mode, "planning");
  assert.equal(frozen.task.metadata["pi.plan"], undefined);
  const children: unknown = JSON.parse(
    (
      await fixture.execute([
        fixture.options.bd,
        "--sandbox",
        "list",
        "--all",
        "--parent",
        bead,
        "--limit",
        "0",
        "--json",
      ])
    ).stdout,
  );
  assert.deepEqual(children, []);
  await saveJson(join(fixture.artifacts, `${item.scenario}-frozen-before-approval.json`), {
    snapshot: frozen,
    children,
  });
}

async function reviewAction(item: Case, pane: number, text: string, limit = 8): Promise<void> {
  for (let count = 0; count < limit; count += 1) {
    if ((await item.terminal.capture(pane)).includes(text)) {
      return;
    }

    await item.terminal.keys(pane, 13);
    await item.terminal.pty.pty.pump(150);
  }
  assert.match(await item.terminal.capture(pane), new RegExp(RegExp.escape(text), "u"));
}

async function approveLeadPlan(item: Case) {
  const { terminal, bead, pane, fixture } = item;
  const send = (text: string) => terminal.send(pane, `${text}\r`);
  const deliverySet = async () =>
    (await snapshot(item)).attempt.leadPlan?.draft?.tasks[0]?.delivery === TaskDelivery.PullRequest;
  await send("/diff");
  await terminal.until("review extension renders", async () =>
    (await capture(item)).includes("Git diff"),
  );
  await terminal.keys(pane, 27);
  await terminal.until(
    "review viewer closes",
    async () => !(await terminal.capture(pane)).includes("Git diff"),
  );
  await send("/plan-delivery inspect pull-request");
  await terminal.until("delivery revision persisted", deliverySet);
  await send("/plan-approve");
  await terminal.until("operator approval prompt", async () =>
    (await capture(item)).includes(`Approve the plan for ${bead}`),
  );
  await reviewAction(item, pane, "Enter start implementation");
  const id = (await snapshot(item)).attempt.id;
  const db = new Attempts(fixture.state);
  try {
    db.change(id, (row) => {
      assert.ok(row.leadPlan?.draft);
      row.leadPlan.draft = reviseDelivery(row.leadPlan.draft, "inspect local");
    });
  } finally {
    db.close();
  }
  assert.equal(
    (await snapshot(item)).attempt.leadPlan?.draft?.tasks[0]?.delivery,
    TaskDelivery.Local,
  );
  await send("");
  await terminal.until("changed delivery rejects the old native confirmation", async () =>
    normalize(await capture(item)).includes("The displayed plan or task revision changed"),
  );
  assert.equal((await snapshot(item)).attempt.leadPlan?.mode, "planning");
  assert.equal((await snapshot(item)).task.metadata["pi.plan"], undefined);
  await send("/plan-delivery inspect pull-request");
  await terminal.until("revised proposal persists for fresh review", deliverySet);
  await send("/plan-approve");
  await terminal.until("fresh delivery confirmation opens", async () =>
    (await capture(item)).includes(`Approve the plan for ${bead}`),
  );
  await reviewAction(item, pane, "Enter start implementation");
  await send("");
  await terminal.until(
    "approved task breakdown persisted",
    async () => (await snapshot(item)).attempt.leadPlan?.mode === LeadMode.Implementing,
  );
  const approved = await snapshot(item);
  const plan = approved.attempt.leadPlan;
  assert.ok(plan?.mode === LeadMode.Implementing);
  assert.equal(approved.task.metadata["pi.plan"], plan.digest);
  assert.equal(new Set(Object.values(plan.children)).size, 2);
  for (const [key, child] of Object.entries(plan.children)) {
    const task = await fixture.task(child);
    assert.equal(task.metadata["pi.plan_key"], key);
    assert.equal(task.metadata["pi.plan"], plan.digest);
    if (key === "inspect") {
      assert.equal(
        z.object({ delivery: z.string() }).parse(task.metadata["pi.plan_task"]).delivery,
        "pull-request",
      );
    }
  }
  const views = z
    .object({
      tasks: z.array(
        z.object({
          id: z.string(),
          dependencies: z.array(z.object({ id: z.string(), dependency_type: z.string() })),
        }),
      ),
    })
    .parse(JSON.parse((await fixture.execute([fixture.driver, "tasks", "--json"])).stdout)).tasks;
  for (const id of Object.values(plan.children)) {
    assert.ok(
      views
        .find((task) => task.id === id)
        ?.dependencies.some(
          (edge) => edge.id === bead && edge.dependency_type === "parent-child",
        ) === true,
    );
  }
  assert.ok(
    views
      .find((task) => task.id === plan.children["verify"])
      ?.dependencies.some(
        (edge) => edge.id === plan.children["inspect"] && edge.dependency_type === "blocks",
      ) === true,
  );
  await saveJson(join(fixture.artifacts, `${item.scenario}-handoff-approved.json`), approved);
  await send("/plan-approve");
  await terminal.until("second approval refused", async () =>
    (await capture(item)).includes("No draft to approve"),
  );
  assert.deepEqual((await snapshot(item)).attempt.leadPlan, plan);
  await send("/plan-delivery inspect local");
  await terminal.until("approved delivery revision refused", async () =>
    normalize(await capture(item)).includes("No unapproved draft to revise"),
  );
  assert.deepEqual((await snapshot(item)).attempt.leadPlan, plan);
  return plan;
}

async function verifyLead(item: Case): Promise<TaskSnapshot> {
  const { terminal, pane, bead } = item;
  await terminal.send(
    pane,
    "/task-submit Acceptance lead verification at src/driver.ts:12 https://github.com/fixture/repo/blob/main/src/driver.ts#L12\r",
  );
  await terminal.until(
    "lead verification persisted",
    async () => (await snapshot(item)).attempt.phase === Phase.Verified,
  );
  const verified = await snapshot(item);
  assert.equal(verified.task.status, "in_progress");
  assert.equal(verified.attempt.verification?.exitCode, 0);
  const collapsed = async () => (await capture(item)).includes(` ✓ Verification passed · ${bead}`);
  await terminal.until("verification event is collapsed", collapsed);
  await terminal.keys(pane, 15);
  await terminal.until("verification expands typed code links", async () => {
    const screen = await capture(item);

    return ["‹›", "driver.ts:12", " ✓ Verification passed"].every((value) =>
      screen.includes(value),
    );
  });
  await terminal.keys(pane, 15);
  await terminal.until("verification folds again", collapsed);
  return verified;
}

type ApprovedPlan = Awaited<ReturnType<typeof approveLeadPlan>>;

async function checkRefreshedPlan(
  item: Case,
  plan: ApprovedPlan,
  verified: TaskSnapshot,
): Promise<void> {
  const { terminal, bead, pane, fixture } = item;
  const send = (value: string) => terminal.send(pane, `${value}\r`);
  await fixture.updateBead(bead, "--acceptance", "Verify the revised criteria before delivery");
  await send("/plan-refresh");
  await terminal.until(
    "refreshed brief invalidates evidence",
    async () => (await snapshot(item)).attempt.verification === null,
  );
  const refreshed = await snapshot(item);
  assert.equal(refreshed.attempt.phase, "running");
  assert.equal(refreshed.attempt.leadPlan?.mode, "planning");
  assert.notEqual(refreshed.attempt.revision, verified.attempt.revision);
  assert.equal(refreshed.attempt.revision, refreshed.task.revision);
  await send("/task-submit The old result should not pass");
  await terminal.until("unapproved verification refused", async () =>
    (await capture(item)).includes("plan before submitting a result"),
  );
  await writeFile(join(fixture.guard, "publisher"), "#!/bin/sh\nexit 91\n", { mode: 0o755 });
  const draft = join(fixture.options.work, "refresh-draft.md");
  await writeFile(draft, "Delivery should require new verification.\n");
  const publication = await fixture.execute(
    [
      fixture.driver,
      "publish",
      bead,
      "--title",
      "feat: verify refreshed brief",
      "--body-file",
      draft,
      "--base",
      "main",
    ],
    { check: false },
  );
  assert.notEqual(publication.code, 0);
  assert.match(publication.stderr, /Verify the managed lead result/u);
  assert.ok(verified.attempt.verification);
  const ready = await fixture.execute(
    [fixture.driver, "ready", bead, "--head", verified.attempt.verification.gitHead],
    { check: false },
  );
  assert.notEqual(ready.code, 0);
  assert.match(ready.stderr, /Verify and commit/u);
  assert.equal((await snapshot(item)).attempt.verification, null);
  await send("Draft a revised plan without new children.");
  await terminal.until(
    "revised plan drafted",
    async () => (await snapshot(item)).attempt.leadPlan?.draft != null,
  );
  await send("/plan-approve");
  await terminal.until("revised approval is visible", async () =>
    (await capture(item)).includes("Enter start implementation"),
  );
  await send("");
  await terminal.until(
    "revised plan approved",
    async () => (await snapshot(item)).attempt.leadPlan?.mode === LeadMode.Implementing,
  );
  assert.deepEqual((await snapshot(item)).attempt.leadPlan?.children, plan.children);
  await send("/task-submit Verified against the refreshed brief");
  await terminal.until(
    "fresh verification persisted",
    async () => (await snapshot(item)).attempt.phase === Phase.Verified,
  );
  assert.equal(
    (await snapshot(item)).attempt.verification?.summary,
    "Verified against the refreshed brief",
  );
}

async function resumeLead(item: Case) {
  const { terminal, bead, launcher, fixture } = item;
  const original = (await snapshot(item)).attempt;
  const exit = join(fixture.options.work, "socrates-resume.exit");
  await terminal.focus(launcher);
  await terminal.send(
    launcher,
    `${shell([fixture.driver, "resume", bead])}; printf '%s' $? > ${quote(exit)}\r`,
  );
  await terminal.until("resume returns", () => existsSync(exit));
  assert.equal(await readFile(exit, "utf8"), "0", await capture(item, launcher));
  const resumed = (await snapshot(item)).attempt;
  for (const key of [
    "id",
    "checkout",
    "transcript",
    "phase",
    "specification",
    "leadPlan",
  ] as const) {
    assert.deepEqual(resumed[key], original[key], key);
  }
  assert.ok(
    resumed.live &&
      resumed.pid !== original.pid &&
      resumed.pane !== null &&
      resumed.checkout &&
      resumed.verification,
  );
  const pane = resumed.pane;
  await terminal.until("verification entry survives resume", async () =>
    (await capture(item, pane)).includes(`✓ Verification passed · ${bead}`),
  );
  return { id: resumed.id, pane, checkout: resumed.checkout, head: resumed.verification.gitHead };
}

async function installPublisherStub(
  item: Case,
  resumed: Awaited<ReturnType<typeof resumeLead>>,
  receipt: string,
  url: string,
) {
  const { fixture } = item;
  const { work } = fixture.options;
  const { head } = resumed;
  const reference = join(work, "origin.git");
  await fixture.execute(["git", "init", "--bare", reference]);
  await fixture.execute(["git", "remote", "add", "origin", reference]);
  await fixture.execute(["git", "push", "origin", "main"]);
  const description = join(work, "description.md");
  await writeFile(description, "Deliver the fixture.\n");
  const publicationId = "fixture-submission";
  const agentId = "fixture-agent";
  const trackedId = "fixture-pr";
  const notice = {
    id: receipt,
    recipientAgentId: agentId,
    workflowPrId: trackedId,
    applicable: true,
    body: "Fixture ready https://github.com/fixture/repo/issues/7",
    readyHead: head,
    sequence: 1n,
  };
  const answers = {
    "pr show": {
      pr: {
        id: trackedId,
        url,
        ownerAgentId: agentId,
        observation: { headSha: head, lifecycle: "merged", targetBase: { ref: "main" } },
      },
    },
    merge: { state: "merged", pr: url, entry: "fixture-entry", chain: "fixture-chain" },
    "chain show": {
      entries: [
        {
          id: "fixture-entry",
          chainId: "fixture-chain",
          prId: "fixture-pr",
          state: "merged",
          mergeCommit: head,
          ready: { head },
          receiptId: `pi-inbox:${receipt}:${head}`,
        },
      ],
    },
  };
  const stub = join(fixture.guard, "publisher-fixture.ts");
  await writeFile(
    stub,
    `
    import { create, fromBinary, toBinary } from ${JSON.stringify(import.meta.resolve("@bufbuild/protobuf"))};
    import { PublicationRequestSchema, PublicationReceiptSchema, PublicationState, PublicationTracking }
      from ${JSON.stringify(import.meta.resolve("../generated/publisher/submissions_pb.ts"))};
    if (process.argv[2] === "publication" && process.argv[3] === "request") {
      const { operation } = fromBinary(PublicationRequestSchema, await Bun.stdin.bytes());
      if (operation.case === "publish") {
        if (operation.value.expectedHead !== ${JSON.stringify(head)} ||
            operation.value.piSessionId !== ${JSON.stringify(resumed.id)} ||
            operation.value.body !== ${JSON.stringify("Deliver the fixture.\n")}) throw new Error("Unexpected typed publication");
      } else if (operation.case !== "receiptId" || operation.value !== ${JSON.stringify(publicationId)}) {
        throw new Error("Unexpected publication receipt lookup");
      }
      await new Promise((done, reject) => process.stdout.write(toBinary(PublicationReceiptSchema,
        create(PublicationReceiptSchema, { id: ${JSON.stringify(publicationId)}, url: ${JSON.stringify(url)},
          state: PublicationState.PUBLISHED, tracking: PublicationTracking.ACTIVE })),
        (error) => error ? reject(error) : done()));
      process.exit(0);
    }
    const answers = new Map(${JSON.stringify(Object.entries(answers))});
    const args = process.argv.slice(2);
    if (["submit-pr", "merge"].includes(args[0])) {
      const index = args.indexOf("--expected-head");
      if (index < 0 || args[index + 1] !== ${JSON.stringify(head)}) throw new Error("Unexpected fixture head");
    }
    const result = answers.get(args.slice(0,2).join(" ")) ?? answers.get(args[0]);
    if (result === undefined) throw new Error("Unexpected Publisher fixture arguments");
    console.log(JSON.stringify(result));
  `,
  );
  await writeFile(
    join(fixture.guard, "publisher"),
    `#!/bin/sh\nexec ${shell([process.execPath, "--no-env-file", stub])} "$@"\n`,
    { mode: 0o755 },
  );
  const state = join(work, "pub");
  await mkdir(state, { mode: 0o700 });
  const socket = join(state, "run.sock");
  let acknowledgements = 0;
  const server = createServer(
    connectNodeAdapter({
      routes(router) {
        router.service(SchedulerService, {
          getServerInfo: () => ({ apiVersion: 2 }),
          getTrackedPullRequest(request) {
            assert.ok(request.id === trackedId || request.id === url);
            return answers["pr show"];
          },
          registerAgent(request) {
            assert.equal(request.target?.sessionId, resumed.id);
            return { agent: { id: agentId, target: request.target } };
          },
          listAgentMessages(request) {
            assert.equal(request.agentId, agentId);
            assert.equal(request.afterSequence, 0n);
            return { messages: [notice], nextSequence: 1n };
          },
          acknowledgeMessage(request) {
            assert.equal(request.id, notice.id);
            assert.equal(request.agentId, agentId);
            acknowledgements++;
            return { message: { ...notice, acknowledgedAtMs: 1n } };
          },
        });
      },
    }),
  );
  server.listen(socket);
  await once(server, "listening");
  await chmod(socket, 0o600);

  return {
    description,
    acknowledgements: () => acknowledgements,
    async [Symbol.asyncDispose]() {
      server.close();
      await once(server, "close");
    },
  };
}

async function deliverAndArchive(item: Case, plan: ApprovedPlan): Promise<void> {
  const resumed = await resumeLead(item);
  const { pane, checkout, head } = resumed;
  const { terminal, bead, fixture } = item;
  const receipt = "00000000-0000-4000-8000-000000000171";
  await using publisher = await installPublisherStub(
    item,
    resumed,
    receipt,
    "https://github.com/fixture/repo/pull/1",
  );
  await fixture.execute([
    fixture.driver,
    "publish",
    bead,
    "--title",
    "feat: deliver fixture",
    "--body-file",
    publisher.description,
    "--base",
    "main",
  ]);
  await terminal.focus(pane);
  for (let count = 0; count < 2; count += 1) {
    await terminal.send(pane, "/publisher-inbox\r");
    await terminal.until("Publisher inbox shows typed PR and issue links", async () => {
      const screen = await capture(item, pane);
      return screen.includes(" fixture/repo#1") && screen.includes("! fixture/repo#7");
    });
    await terminal.keys(pane, 27);
    await terminal.until("Publisher receipt renders in the transcript", async () =>
      (await capture(item, pane)).includes("Publisher receipt ·  fixture/repo#1"),
    );
  }
  assert.equal(publisher.acknowledgements(), 1);
  await terminal.until(
    "Publisher inbox closes",
    async () => !(await terminal.capture(pane)).includes("Fixture ready"),
  );
  await terminal.until("footer shows the tracked PR", async () =>
    (await capture(item, pane))
      .split("\n")
      .some((line) => ["▣ ", " #1", "⊛ 6.1 \uE30D"].every((text) => line.includes(text))),
  );
  await exitPi(item, "resumed Pi exits", pane);
  await fixture.execute([fixture.driver, "merge", bead, "--head", head, "--notice", receipt]);
  const pending = await fixture.execute([fixture.driver, "archive", bead], { check: false });
  assert.notEqual(pending.code, 0);
  assert.match(pending.stderr, /Settle child beads/u);
  assert.ok(existsSync(checkout.path));
  assert.equal((await snapshot(item)).task.status, "in_progress");
  for (const key of ["inspect", "verify"]) {
    const child = plan.children[key];
    assert.ok(child !== undefined);
    await fixture.execute([fixture.options.bd, "--sandbox", "close", child]);
  }
  const archive = async () =>
    z
      .looseObject({ phase: z.literal("archived"), archiveManifest: z.string() })
      .parse(JSON.parse((await fixture.execute([fixture.driver, "archive", bead])).stdout));
  const archived = await archive();
  assert.equal(existsSync(checkout.path), false);
  assert.equal((await snapshot(item)).task.status, "closed");
  const index = fixture.allocations.findIndex(({ task_id }) => task_id === checkout.task_id);
  assert.ok(index >= 0);
  fixture.allocations.splice(index, 1);
  const transcript = join(dirname(archived.archiveManifest), `${resumed.id}.jsonl`);
  assert.ok(existsSync(archived.archiveManifest) && existsSync(transcript));
  const entry = z.object({
    type: z.string(),
    customType: z.string().optional(),
    data: z.unknown().optional(),
  });
  const event = z.object({ kind: z.string(), notice: z.string().optional() });
  const events = (await readFile(transcript, "utf8"))
    .trim()
    .split("\n")
    .flatMap((line) => {
      const parsed = entry.parse(JSON.parse(line));

      return parsed.type === "custom" && parsed.customType === "studio:transcript-event"
        ? [event.parse(parsed.data)]
        : [];
    });
  assert.deepEqual(
    events.map(({ kind, notice }) => [kind, notice]),
    [
      ["verification", undefined],
      ["octo", undefined],
      ["octo", receipt],
    ],
  );
  assert.deepEqual(await archive(), archived);
  await cp(dirname(archived.archiveManifest), join(fixture.artifacts, "archive"), {
    recursive: true,
  });
}

async function discoveryDeliveryReview(item: Case): Promise<void> {
  const { fixture, terminal, launcher: pane } = item;
  const { repository, bd, work, beads } = fixture.options;
  const config = z
    .looseObject({
      integrations: z.looseObject({
        publisher: z.looseObject({ executable: z.string().optional() }),
      }),
      runtime: z.unknown().optional(),
    })
    .parse(JSON.parse(await readFile(fixture.configuration, "utf8")));
  const beadCli = join(fixture.guard, "discovery-bd");
  await writeFile(
    beadCli,
    `#!/bin/sh\nTMPDIR=${quote(dirname(work))} exec ${quote(bd)} --sandbox "$@"\n`,
    {
      mode: 0o755,
    },
  );
  const { database } = z
    .object({ database: z.string() })
    .parse(
      JSON.parse((await fixture.execute([beadCli, "-C", repository, "context", "--json"])).stdout),
    );
  config.runtime = {
    enabled: true,
    projects: [
      {
        root: repository,
        source: beads,
        base: "main",
        beadsWorkspace: repository,
        beadsExecutable: beadCli,
        beadsDatabase: database,
      },
    ],
  };
  const publisher = join(fixture.guard, "publisher");
  await writeFile(
    publisher,
    '#!/bin/sh\n[ "$1 $2" = "pr instructions" ] || exit 91\nprintf "Native fixture publication instructions\\n"\n',
    { mode: 0o755 },
  );
  config.integrations.publisher.executable = publisher;
  await saveJson(fixture.configuration, config);
  const store = new Discoveries(fixture.state);
  try {
    const discovery = store.create(repository, "native-delivery", "Native delivery approval");
    store.change(discovery.id, (row) => {
      const draft = specDraft.parse({
        objective: "Use the reviewed local and pull request delivery routes.",
        scope: ["Delivery for the two fixture tasks"],
        requirements: [
          {
            id: "R1",
            outcome: "Review both delivery routes",
            acceptance: "Reject a changed route before queueing",
          },
        ],
        decisions: [
          {
            id: "D1",
            decision: "Keep the local task local and publish the PR task",
            basis: "decided",
            evidence: "The operator selected the PR task for publication",
            disposition: "resolved",
            uncertainty: "None",
          },
        ],
        deliveryPolicy: {
          decisionId: "D1",
          pullRequests: "selected",
          publish: ["pr"],
          merge: "manual",
        },
        blockingQuestions: [],
        coverage: {
          domains: ["engineering"],
          assessments: coveragePropertyCatalog
            .filter(({ domain }) => domain === "universal" || domain === "engineering")
            .map(({ id, label }) => ({
              propertyId: id,
              status: "satisfied",
              reason: `The delivery fixture records ${label}.`,
            })),
        },
      });
      const specification = {
        status: SpecStatus.Frozen,
        version: 1,
        draft,
        acceptedRevision: row.revision,
        approvalAt: new Date().toISOString(),
      };
      row.specification = { ...specification, coverageRevision: coverageToken(specification) };
      row.planSpecificationRevision = specificationToken(specification);
      const assignment = { capability: "standard", reasoning: "off" };
      row.leadPlan.draft = draftSchema.parse({
        summary: "Mixed delivery proposal",
        pullRequestMerge: "manual",
        tasks: [
          {
            key: "local",
            title: "Local task",
            description: "Local result",
            acceptance: "Verified",
            delivery: "local",
            requirements: ["R1"],
            assignment,
          },
          {
            key: "pr",
            title: "PR task",
            description: "Published result",
            acceptance: "Reviewed",
            delivery: "pull-request",
            requirements: ["R1"],
            assignment,
          },
        ],
      });
    });
    const exit = join(work, "discovery-delivery.exit");
    const command = shell([
      fixture.driver,
      "lead",
      "--",
      "--offline",
      "--no-mcp",
      "--provider",
      admittedModel.provider,
      "--model",
      admittedModel.id,
    ]);
    await terminal.send(pane, `${command}; touch ${quote(exit)}\r`);
    await terminal.until("independent discovery lead opens", async () =>
      (await terminal.capture(pane)).includes("Press ctrl+o to show full startup help"),
    );
    await terminal.send(pane, "/discoveries");
    await terminal.keys(pane, 13);
    await terminal.until("native discovery picker opens", async () =>
      (await terminal.capture(pane)).includes("Select a saved discovery"),
    );
    await terminal.keys(pane, 13);
    await terminal.until("native delivery discovery selected", async () => {
      const screen = await terminal.capture(pane);

      return (
        screen.includes("Local task") &&
        screen.includes("PR task") &&
        !screen.includes("Select a saved discovery")
      );
    });
    await terminal.send(pane, "/plan-approve");
    await terminal.keys(pane, 13);
    await terminal.until("discovery approval opens", async () =>
      (await capture(item, pane)).includes("Approve Native delivery approval"),
    );
    await reviewAction(item, pane, "Enter to create tasks and implement", 20);
    await writeFile(
      join(fixture.artifacts, "discovery-delivery-review.txt"),
      await capture(item, pane),
    );
    store.change(discovery.id, (row) => {
      assert.ok(row.leadPlan.draft);
      row.leadPlan.draft = reviseDelivery(row.leadPlan.draft, "local pull-request");
    });
    await terminal.keys(pane, 13);
    await terminal.until("changed discovery delivery rejects old confirmation", async () => {
      const screen = await capture(item, pane);

      return (
        screen.includes("The displayed breakdown") && screen.includes("changed; review it again")
      );
    });
    const final = store.get(discovery.id);
    assert.equal(final.approved, undefined);
    assert.equal(final.handoff, undefined);
    assert.equal(final.graph, undefined);
    await saveJson(join(fixture.artifacts, "discovery-delivery-rejected.json"), final);
    await terminal.keys(pane, 4);
    await terminal.until("independent discovery lead exits", () => existsSync(exit));
  } finally {
    store.close();
  }
}

export const localScenarios: readonly LocalScenario[] = [
  "accepted",
  "failed-check",
  "changed-brief",
  "lead-plan",
  "lead-plan-refinement",
  "socrates",
  "socrates-ready",
];

export async function exerciseScenario(
  item: Case,
  report: Report,
  provider: LocalProvider,
): Promise<TaskSnapshot> {
  const { scenario } = item;
  await (scenario === "accepted" || scenario === "failed-check" || scenario === "changed-brief"
    ? workerSubmission(item, scenario, provider, report)
    : leadScenario(item, scenario));
  return await snapshot(item);
}

async function leadScenario(
  item: Case,
  scenario: Exclude<LocalScenario, WorkerScenario>,
): Promise<void> {
  if (scenario === "lead-plan-refinement") {
    await exerciseManagedRefinement(item);
    return;
  }

  await waitForLead(item);
  if (scenario !== "lead-plan") {
    await freezeSpecification(item, scenario === "socrates");
  }

  const plan = await approveLeadPlan(item);
  const verified = await verifyLead(item);
  if (scenario === "lead-plan") {
    await checkRefreshedPlan(item, plan, verified);
  }

  await exitPi(item, "lead Pi exit");
  if (scenario === "lead-plan") {
    await discoveryDeliveryReview(item);
  }

  if (scenario === "socrates") {
    await deliverAndArchive(item, plan);
  }
}

async function exerciseManagedRefinement(item: Case): Promise<void> {
  const original = await item.terminal.until(
    "read-only lead drafts plan",
    async () => (await snapshot(item)).attempt.leadPlan?.draft,
  );
  assert(original !== undefined && original !== null);
  await item.terminal.focus(item.pane);
  await item.terminal.send(item.pane, `${managedAmendment}\r`);
  await item.terminal.until(
    "managed amendment saves before approval",
    async () =>
      (await snapshot(item)).attempt.leadPlan?.draft?.tasks.some(
        ({ key, acceptance }) => key === "verify" && acceptance === managedAcceptance,
      ) === true,
  );
  const amended = await snapshot(item);
  assert.equal(amended.attempt.leadPlan?.mode, LeadMode.Planning);
  assert.deepEqual(
    amended.attempt.leadPlan.draft?.tasks,
    original.tasks.map((task) =>
      task.key === "verify" ? { ...task, acceptance: managedAcceptance } : task,
    ),
  );
  assert.equal(amended.task.metadata["pi.plan"], undefined);
  await exitPi(item, "lead Pi exit");
}
