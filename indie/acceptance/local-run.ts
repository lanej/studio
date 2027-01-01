import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { fixtureMetricsEnv } from "./beads-fixture.ts";
import { withBeadsHttp } from "./beads-http-fixture.ts";
import { AssignmentProvider, exerciseAssignmentInput } from "./local_assignment.ts";
import { DispatchProvider, exerciseInteractiveDispatch } from "./local_dispatch.ts";
import {
  Fixture,
  saveJson,
  scenarioSchema,
  type Report,
  type RunOptions,
} from "./local_fixture.ts";
import { admittedModel, startProvider, type LocalProvider } from "./local_provider.ts";
import { exerciseScenario, launch, localScenarios } from "./local_scenarios.ts";
import { requireProducer } from "../integrations/producer.ts";
import { fixtureProducerApi } from "./producer-source.ts";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));

async function nativeJourney(
  options: RunOptions,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  retention: { required: boolean },
): Promise<Report> {
  const assignment = options.scenario === "assignment-input" ? new AssignmentProvider() : undefined;
  const dispatch =
    options.scenario === "interactive-dispatch" || options.scenario === "supervision"
      ? new DispatchProvider()
      : undefined;
  const runtime = await mkdtemp("/tmp/pi-zj-");
  let fixture: Fixture | undefined;
  let provider: LocalProvider | undefined;
  let api: Awaited<ReturnType<typeof fixtureProducerApi>> | undefined;
  let terminal: Awaited<ReturnType<Fixture["startTerminal"]>> | undefined;
  let report: Report | undefined;
  let terminalStarted = false;
  const failures: unknown[] = [];

  try {
    fixture = new Fixture(options, runtime, env, signal);
    if (options.scenario !== "supervision") {
      const respond =
        assignment !== undefined
          ? (request: Parameters<AssignmentProvider["respond"]>[0]) => assignment.respond(request)
          : dispatch !== undefined
            ? (request: Parameters<DispatchProvider["respond"]>[0]) => dispatch.respond(request)
            : undefined;
      provider = startProvider(respond);
    }

    await fixture.prepare(provider?.port ?? 0);
    api = await fixtureProducerApi(await requireProducer(), fixture.env);
    fixture.env["STUDIO_PRODUCER_SOCKET"] = api.socket;
    report = {
      runtime:
        assignment !== undefined || dispatch !== undefined
          ? "real Pi TUI and native Zellij with isolated Beads HTTP and Dolt"
          : "real Pi TUI, native worktree manager, Beads HTTP and Dolt",
      submission:
        options.scenario === "supervision"
          ? "native Pi steering; live Codex provider"
          : assignment !== undefined || dispatch !== undefined
            ? "native Pi steering; deterministic loopback provider"
            : "task_submit_result and native /task-submit; deterministic loopback provider, no external inference",
      paseo: "unreachable endpoint and failing executable sentinel",
      session: fixture.name,
      cases: [],
      artifacts: fixture.artifacts,
      outcome: "failed",
      cleanup: "pending",
    };
    terminalStarted = true;
    const sessionTerminal = await fixture.startTerminal();
    terminal = sessionTerminal;
    await sessionTerminal.until("fixture shell", () =>
      sessionTerminal.pty.output.includes("local-run-ready> "),
    );
    const terminals = await sessionTerminal.terminals();
    assert.equal(terminals.length, 1);
    const [launcher] = terminals;
    assert.ok(launcher);
    if (assignment !== undefined) {
      await exerciseAssignmentInput(
        fixture,
        sessionTerminal,
        launcher.id,
        launcher.tab_id,
        report,
        assignment,
      );
    } else if (dispatch !== undefined) {
      await exerciseInteractiveDispatch(fixture, sessionTerminal, launcher.id, report, dispatch);
    } else {
      assert.ok(provider);
      const selected =
        options.scenario === undefined
          ? localScenarios
          : localScenarios.filter((scenario) => scenario === options.scenario);
      assert.ok(selected.length > 0);
      for (const scenario of selected) {
        const item = await launch(fixture, sessionTerminal, launcher.id, launcher.tab_id, scenario);
        report.cases.push({
          scenario,
          bead: item.bead,
          evidence: await exerciseScenario(item, report, provider),
        });
      }
      assert.equal(
        provider.alternateRequests.length,
        0,
        "Managed Pi sent data to an alternate provider",
      );
      assert.ok(
        provider.requests.every(({ model }) => model === admittedModel.id),
        "Managed Pi used a different model",
      );
    }

    await fixture.checkSentinels();
  } catch (error) {
    failures.push(error);
  }

  assignment?.release.open();
  dispatch?.release();
  retention.required ||= fixture?.cleanupUncertain === true;

  async function observe(effect: () => Promise<void>, cleanup = false): Promise<void> {
    try {
      await effect();
    } catch (error) {
      failures.push(error);
      if (cleanup) {
        retention.required = true;
      }
    }
  }

  if (terminal !== undefined && fixture !== undefined) {
    const owned = terminal;
    const prepared = fixture;
    await observe(() => writeFile(join(prepared.artifacts, "terminal.ansi"), owned.pty.output));
    await observe(() => owned.close(), true);
    if (!retention.required) {
      await observe(() => prepared.pruneWorktrees(), true);
    }
  } else if (terminalStarted) {
    retention.required = true;
  }

  if (provider !== undefined) {
    const loopback = provider;
    await observe(() => loopback.stop(), true);
  }

  const control = api;
  if (control !== undefined) {
    await observe(() => control[Symbol.asyncDispose](), true);
  }

  const prepared = fixture;
  if (prepared !== undefined) {
    await observe(() => prepared.removeCopiedAuth(), true);
  }

  if (!retention.required) {
    await observe(() => rm(runtime, { recursive: true, force: true }), true);
  }

  if (retention.required) {
    console.error(`Preserved isolated Zellij runtime for cleanup inspection: ${runtime}`);
  }

  if (report !== undefined) {
    const final = report;
    await observe(() =>
      saveJson(join(final.artifacts, "provider-requests.json"), provider?.requestEvidence ?? []),
    );
    final.outcome = failures.length === 0 ? "passed" : "failed";
    if (!retention.required) {
      final.cleanup = "confirmed";
    }

    await observe(() => saveJson(join(final.artifacts, "report.json"), final));
  }

  if (failures.length === 1 && failures[0] instanceof Error) {
    throw failures[0];
  }

  if (failures.length > 0) {
    throw new AggregateError(failures, "Managed native acceptance failed", { cause: failures[0] });
  }

  assert.ok(report);
  return report;
}

const scenario =
  process.env["STUDIO_ACCEPTANCE_CASE"] === undefined
    ? undefined
    : scenarioSchema.parse(process.env["STUDIO_ACCEPTANCE_CASE"]);
const runtime = z
  .object({ bd: z.string(), dolt: z.string() })
  .parse(
    process.env["STUDIO_NATIVE_BD"] !== undefined && process.env["STUDIO_NATIVE_DOLT"] !== undefined
      ? { bd: process.env["STUDIO_NATIVE_BD"], dolt: process.env["STUDIO_NATIVE_DOLT"] }
      : JSON.parse(
          await readFile(
            process.env["STUDIO_NATIVE_RUNTIME"] ??
              join(homedir(), ".local/share/beads-service/runtime.json"),
            "utf8",
          ),
        ),
  );
const bd = process.env["STUDIO_NATIVE_BD"] ?? runtime.bd;
const dolt = process.env["STUDIO_NATIVE_DOLT"] ?? runtime.dolt;
if (scenario === "interactive-dispatch" || scenario === "supervision") {
  await execute(process.execPath, ["--no-env-file", join(root, "scripts/prepare-delegation.mjs")], {
    cwd: root,
    timeout: 30_000,
  });
}

const interrupt = new AbortController();
const onInterrupt = () => {
  interrupt.abort(new Error("Native acceptance interrupted"));
};
process.once("SIGTERM", onInterrupt);
process.once("SIGINT", onInterrupt);
const retention = { required: false };
try {
  const report = await withBeadsHttp(
    bd,
    dolt,
    async (fixture, source) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        DOLT_ROOT_PATH: join(fixture.directory, "dolt-home"),
        DOLT_CLI_NO_UPDATE_CHECK: "1",
        ...fixtureMetricsEnv,
        PATH: `${dirname(dolt)}:${process.env["PATH"] ?? ""}`,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      };
      const signal = AbortSignal.any([
        interrupt.signal,
        AbortSignal.timeout(scenario === "supervision" ? 420_000 : 240_000),
      ]);

      return await nativeJourney(
        {
          root,
          work: fixture.directory,
          repository: fixture.workspace,
          bd,
          beads: source,
          output: process.env["STUDIO_ACCEPTANCE_OUTPUT"],
          scenario,
          codexAuth:
            scenario === "supervision"
              ? join(process.env["CODEX_HOME"] ?? join(homedir(), ".codex"), "auth.json")
              : undefined,
        },
        env,
        signal,
        retention,
      );
    },
    { retainDirectory: () => retention.required },
  );
  console.log(JSON.stringify(report, null, 2));
} finally {
  process.off("SIGTERM", onInterrupt);
  process.off("SIGINT", onInterrupt);
}
