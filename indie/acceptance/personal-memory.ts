import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { Database } from "bun:sqlite";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { processFailure, run } from "../process.ts";
import {
  flat,
  outputArgument,
  PiTerminal,
  root as packageRoot,
  temporary,
  writeJson,
} from "./pi-terminal-fixture.ts";
import {
  assigned,
  inherited,
  lesson,
  loopbackMemoryModel,
  oneoff,
  personal,
  privatePreference,
  project,
  projectCorrection,
  relatedSituation,
  sessionUsageCase,
  terra,
  updated,
} from "./personal-memory-model.ts";
import { checkMemoryRendering } from "./personal-memory-rendering.ts";

const rpcEvent = z.object({
  id: z.string().optional(),
  type: z.string().optional(),
  method: z.string().optional(),
  message: z.string().optional(),
  success: z.boolean().optional(),
  data: z.unknown().optional(),
});

type RpcEvent = z.infer<typeof rpcEvent>;

class RpcSession {
  private readonly child;
  private readonly reader;
  readonly events: RpcEvent[] = [];
  private cursor = 0;
  private stderr = "";
  private exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  private startError: Error | undefined;

  constructor(
    private readonly label: string,
    argv: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
  ) {
    const [executable, ...args] = argv;
    assert.ok(executable !== undefined);
    this.child = spawn(executable, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    this.reader = createInterface({ input: this.child.stdout });
    this.reader.on("line", (line) => {
      try {
        const result = rpcEvent.safeParse(JSON.parse(line));
        if (result.success) {
          this.events.push(result.data);
        }
      } catch {
        // Only RPC JSON lines participate in the protocol assertions.
      }
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString();
    });
    this.child.stdin.on("error", (error) => {
      if (!("code" in error) || error.code !== "EPIPE") {
        this.startError ??= error;
      }
    });
    this.child.on("error", (error) => {
      this.startError = error;
    });
    this.child.once("close", (code, signal) => {
      this.exit = { code, signal };
    });
  }

  send(event: object): void {
    this.child.stdin.write(`${JSON.stringify(event)}\n`);
  }

  async until(description: string, predicate: (event: RpcEvent) => boolean): Promise<RpcEvent> {
    const deadline = performance.now() + 15000;
    while (performance.now() < deadline) {
      const index = this.events.findIndex(
        (event, position) => position >= this.cursor && predicate(event),
      );
      const event = this.events[index];
      if (event !== undefined) {
        this.cursor = index + 1;
        return event;
      }

      if (this.startError !== undefined) {
        throw this.startError;
      }

      if (this.exit !== undefined) {
        break;
      }

      await Bun.sleep(25);
    }
    throw new Error(
      `${this.label}: ${description}\n${this.stderr}\n${JSON.stringify(this.events.slice(-12))}`,
    );
  }

  notices(): string[] {
    return this.events.flatMap((event) =>
      event.method === "notify" && event.message !== undefined ? [event.message] : [],
    );
  }

  diagnostic(): string {
    return [this.stderr.trim(), ...this.notices()].filter((line) => line.length > 0).join("\n");
  }

  private async waitForExit(ms: number): Promise<boolean> {
    const deadline = performance.now() + ms;
    while (performance.now() < deadline) {
      if (this.exit !== undefined) {
        return true;
      }

      await Bun.sleep(25);
    }
    return this.exit !== undefined;
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    try {
      if (!(await this.waitForExit(3000))) {
        this.child.kill("SIGTERM");
        if (!(await this.waitForExit(2000))) {
          this.child.kill("SIGKILL");
          assert.ok(
            await this.waitForExit(2000),
            `${this.label}: the owned Pi RPC process did not exit`,
          );
        }
      }

      assert.equal(
        this.exit?.code,
        0,
        `${this.label}: Pi RPC exited (${String(this.exit?.signal)})\n${this.stderr}`,
      );
    } finally {
      this.reader.close();
    }
  }
}

async function waitFor(label: string, predicate: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    if (await predicate()) {
      return;
    }

    await Bun.sleep(50);
  }
  throw new Error(label);
}

interface MemoryCase {
  privateMode?: boolean;
  enabled?: boolean;
  taskBound?: boolean;
  expectedNote?: string;
  expectedUnreported?: number;
  inspectMemory?: boolean;
  extractionModel?: string;
  reportedUsageModel?: string;
  expectedWarning?: string;
  expectedStartupError?: string;
  replaceMemoryModelDuringStartup?: string;
  leadModel?: string;
  extractionAssignment?: { provider: string; model: string; reasoning: "off" | "medium" };
  expectedSelection?: string;
  expectedFailure?: string;
  expectedSessionTokens?: number;
  switchLead?: { provider: string; modelId: string };
}

async function check(directory: string): Promise<void> {
  const agent = join(directory, "agent");
  const config = join(directory, "studio.toml");
  const memory = join(agent, "studio-personal-memory");
  const studio = join(packageRoot, "scripts/indie");
  const first = join(directory, "first");
  const second = join(directory, "second");
  for (const path of [agent, first, second]) {
    await mkdir(path);
  }
  const env = {
    PATH: process.env["PATH"],
    LANG: process.env["LANG"],
    TMPDIR: process.env["TMPDIR"],
    HOME: directory,
    PI_CODING_AGENT_DIR: agent,
    PI_TELEMETRY: "0",
    PI_SKIP_VERSION_CHECK: "1",
    STUDIO_CONFIG: config,
    XDG_CONFIG_HOME: join(directory, "config"),
    XDG_STATE_HOME: join(directory, "state"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const model = loopbackMemoryModel();
  const requests = model.requests;

  function memoryUsage(selected = "tiny", provider = "fixture") {
    const database = new Database(join(memory, "usage.db"), { readonly: true });
    try {
      database.run("PRAGMA busy_timeout = 5000");
      const row = database
        .query<
          { attempts: number; reported: number; total: number; input: number; output: number },
          [string, string]
        >("SELECT attempts, reported, total, input, output FROM studio_memory_usage WHERE provider = ? AND model = ?")
        .get(provider, selected);
      if (row === null) {
        return { attempts: 0, missing: 0, total: 0 };
      }

      assert.deepEqual(
        [row.total, row.input, row.output],
        [row.reported * 15, row.reported * 10, row.reported * 5],
      );
      return { attempts: row.attempts, missing: row.attempts - row.reported, total: row.total };
    } finally {
      database.close();
    }
  }

  async function waitForReportedUsage(
    label: string,
    usage: { selected: string; provider: string; baseline: ReturnType<typeof memoryUsage> },
    phase: "initial" | "switched",
  ) {
    const { selected, provider, baseline } = usage;
    let expected = baseline;
    let observed = baseline;
    await waitFor(
      `${label}: ${phase} token accounting did not settle for ${provider}/${selected}`,
      () => {
        const calls = requests.filter(
          (row) => row.case === label && row.direct && row.model === selected,
        );
        expected = {
          attempts: baseline.attempts + calls.length,
          missing: baseline.missing,
          total: baseline.total + 15 * calls.length,
        };
        observed = memoryUsage(selected, provider);
        return calls.some((row) => row.phase === phase) && isDeepStrictEqual(observed, expected);
      },
    ).catch((error: unknown) => {
      throw new Error(
        `${label}: expected usage ${JSON.stringify(expected)}, observed ${JSON.stringify(observed)}`,
        {
          cause: error,
        },
      );
    });
  }

  async function exercise(
    label: string,
    cwd: string,
    prompts: string[] = [],
    options: MemoryCase = {},
  ) {
    const {
      privateMode = false,
      enabled = true,
      taskBound = false,
      expectedNote,
      expectedUnreported,
      inspectMemory,
      extractionModel,
      reportedUsageModel,
      expectedWarning,
      expectedStartupError,
      replaceMemoryModelDuringStartup,
      leadModel = "tiny",
      extractionAssignment,
      expectedSelection,
      expectedFailure,
      expectedSessionTokens,
      switchLead,
    } = options;
    const provider = extractionAssignment?.provider ?? "fixture";
    const usage =
      reportedUsageModel === undefined
        ? undefined
        : {
            selected: reportedUsageModel,
            provider,
            baseline: memoryUsage(reportedUsageModel, provider),
          };
    model.select(label);
    const legacySelection =
      extractionModel === undefined ? "" : `model = ${JSON.stringify(extractionModel)}\n`;
    let settings = `[personalMemory]\nenabled = ${String(enabled)}\n${legacySelection}`;
    if (extractionAssignment !== undefined) {
      for (const role of ["lead", "worker", "reviewer", "explorer"]) {
        settings += `\n[profile.${role}]\nprovider = "fixture"\nmodel = "tiny"\nreasoning = "off"\n`;
      }
      settings += "\n[profile.memory]\n";
      for (const [key, value] of Object.entries(extractionAssignment)) {
        settings += `${key} = ${JSON.stringify(value)}\n`;
      }
    }

    await writeFile(config, settings);
    const args = [
      studio,
      "lead",
      "--",
      "--mode",
      "rpc",
      "--offline",
      "--no-mcp",
      "--model",
      `fixture/${leadModel}`,
    ];
    if (privateMode) {
      args.push("--no-session");
    }

    let replacement: string | undefined;
    if (replaceMemoryModelDuringStartup !== undefined) {
      assert.ok(extractionAssignment);
      const extension = join(directory, "replace-launch-config.ts");
      replacement = settings.replace(
        `model = ${JSON.stringify(extractionAssignment.model)}`,
        `model = ${JSON.stringify(replaceMemoryModelDuringStartup)}`,
      );
      await writeFile(
        extension,
        `import { renameSync, writeFileSync } from "node:fs";
const config = ${JSON.stringify(config)};
export default function () {
  writeFileSync(config + ".replacement", ${JSON.stringify(replacement)});
  renameSync(config + ".replacement", config);
}
`,
      );
      args.push("--extension", extension);
    }

    if (expectedStartupError !== undefined) {
      await assert.rejects(run(studio, args.slice(1), { cwd, env }), (error: unknown) => {
        const failure = processFailure(error);
        assert.equal(failure.code, 1, failure.message);
        const stderr = failure.stderr ?? "";
        assert.ok(stderr.includes(config), stderr);
        assert.ok(stderr.includes(expectedStartupError), stderr);
        return true;
      });
      if (replacement !== undefined) {
        assert.equal(await readFile(config, "utf8"), replacement);
      }

      return [];
    }

    const session = new RpcSession(
      label,
      args,
      cwd,
      taskBound ? { ...env, STUDIO_ATTEMPT: "memory-fixture" } : env,
    );
    let primary: unknown;
    try {
      session.send({ id: "commands", type: "get_commands" });
      const reply = await session.until(
        "get_commands did not respond",
        ({ id }) => id === "commands",
      );
      const { commands } = z
        .object({ commands: z.array(z.object({ name: z.string() })) })
        .parse(reply.data);
      const names = new Set(commands.map(({ name }) => name));
      assert.ok(names.has("studio-status"), label);
      assert.equal(names.has("memory"), enabled && !privateMode && !taskBound, label);
      if (replacement !== undefined) {
        assert.equal(await readFile(config, "utf8"), replacement);
      }

      for (const [index, message] of prompts.entries()) {
        if (switchLead !== undefined && index === 3) {
          assert.ok(usage, `${label}: switching lead requires an accounting assertion`);
          await waitForReportedUsage(label, usage, "initial");
          session.send({ id: "switch-lead", type: "set_model", ...switchLead });
          const switched = await session.until(
            "set_model did not respond",
            ({ id }) => id === "switch-lead",
          );
          assert.equal(switched.success, true, JSON.stringify(switched));
          model.switchLead();
        }

        session.send({ id: "prompt", type: "prompt", message });
        await session.until("agent did not settle", ({ type }) => type === "agent_end");
      }
      if (expectedNote !== undefined) {
        const path = join(memory, "USER.md");
        await waitFor(`${label}: expected note was not saved: ${expectedNote}`, async () => {
          try {
            return (await readFile(path, "utf8")).includes(expectedNote);
          } catch (error) {
            if (processFailure(error).code === "ENOENT") {
              return false;
            }

            throw error;
          }
        });
        await waitFor(`${label}: no automatic review notice`, () =>
          session.notices().includes("💾 Memory updated"),
        );
        assert.ok(
          !session.notices().some((message) => message.includes(expectedNote)),
          "RPC notices stay private",
        );
        session.send({ id: "changes", type: "prompt", message: "/memory changes" });
        const review = await session.until(
          "missing automatic review diff",
          ({ method, message }) => method === "notify" && message?.includes(expectedNote) === true,
        );
        const diff = flat(review.message ?? "");
        if (label === "capture") {
          assert.equal(
            diff,
            `💾 Memory updated + Memory ${lesson} + User ${personal} is a personal preference`,
          );
        } else if (label === "correct") {
          assert.equal(
            diff,
            `💾 Memory updated - User ${personal} is a personal preference + User ${updated} is the preferred workflow`,
          );
        }
      }

      if (usage !== undefined) {
        await waitForReportedUsage(label, usage, switchLead === undefined ? "initial" : "switched");
      }

      if (expectedUnreported !== undefined) {
        await waitFor(
          `${label}: unreported attempt was not recorded`,
          () => memoryUsage().missing >= expectedUnreported,
        );
      }

      if (inspectMemory === true) {
        session.send({ id: "memory", type: "prompt", message: "/memory" });
        const notice = await session.until(
          "memory notice did not appear",
          ({ method, message }) =>
            method === "notify" && message?.includes("Background memory usage") === true,
        );
        const { attempts, missing, total } = memoryUsage();
        assert.ok(notice.message?.includes(lesson) === true, notice.message);
        assert.ok(notice.message.includes(`fixture/tiny: ${String(total)} tokens`), notice.message);
        assert.ok(
          notice.message.includes(
            `${String(attempts)} requests; ${String(missing)} without token counts`,
          ),
          notice.message,
        );
      }

      if (expectedWarning !== undefined) {
        if (!session.notices().some((message) => message.includes(expectedWarning))) {
          await session.until(
            `missing expected warning: ${expectedWarning}`,
            ({ method, message }) =>
              method === "notify" && message?.includes(expectedWarning) === true,
          );
        }

        assert.deepEqual(
          session.notices().filter((message) => message.includes(expectedWarning)).length,
          1,
          label,
        );
      }

      if (expectedSelection !== undefined || expectedFailure !== undefined) {
        session.send({ id: "memory-status", type: "prompt", message: "/memory" });
        const { message } = await session.until(
          "memory extraction status did not appear",
          ({ method, message }) =>
            method === "notify" && message?.includes("Memory extraction:") === true,
        );
        assert.ok(message !== undefined, label);
        if (expectedSelection !== undefined) {
          assert.ok(message.includes(expectedSelection), message);
        }

        if (expectedFailure !== undefined) {
          assert.ok(message.includes("Last extraction failure:"), message);
          assert.ok(message.includes(expectedFailure), message);
        }
      }

      if (expectedSessionTokens !== undefined) {
        session.send({ id: "stats", type: "get_session_stats" });
        const { data } = await session.until(
          "Session statistics did not respond",
          ({ id }) => id === "stats",
        );
        const { tokens } = z.object({ tokens: z.object({ total: z.number() }) }).parse(data);
        assert.equal(tokens.total, expectedSessionTokens, label);
      }
    } catch (error) {
      primary = error;
    }
    try {
      await session.close();
    } catch (error) {
      if (primary === undefined) {
        primary = error;
      } else {
        console.error("Could not settle the fixture RPC process", error);
      }
    }
    if (primary !== undefined) {
      const baseline = primary instanceof Error ? primary.message : "Personal memory case failed";
      const observed = requests.filter((entry) => entry.case === label);
      throw new Error(
        `${baseline}\n${session.diagnostic()}\nLoopback requests: ${JSON.stringify(observed)}`,
        {
          cause: primary,
        },
      );
    }

    assert.deepEqual(model.failures, [], "Loopback provider rejected a fixture request");
    return session.notices();
  }

  function toolResult(label: string, fragment: string): boolean {
    return requests.some((row) => row.case === label && row.result?.includes(fragment) === true);
  }

  async function checkSessionTotals() {
    const sessionDir = join(directory, "usage-sessions");
    await mkdir(sessionDir);
    await writeFile(config, "[personalMemory]\nenabled = true\n");
    await writeFile(
      join(memory, "USER.md"),
      "Use 12-hour time in schedules.\n§\nSend a daily email digest.",
    );
    model.select(sessionUsageCase);
    const seeded = "Saved lead session fixture.";
    const manager = SessionManager.create(first, sessionDir);
    manager.appendMessage({ role: "user", content: seeded, timestamp: Date.now() });
    const session = manager.getSessionFile();
    assert.ok(session !== undefined);
    const output = outputArgument();
    const terminalOptions = {
      project: first,
      env: { ...env, TERM: "xterm-256color", COLORTERM: "truecolor" },
      args: [
        "--session-dir",
        sessionDir,
        "--theme",
        join(packageRoot, "resources/sage-midnight.json"),
        "--use-theme",
        "sage-midnight",
      ],
      columns: 100,
      rows: 48,
      session,
      ...(output === undefined ? {} : { output }),
    };
    const capture = async (terminal: PiTerminal, phase: string) => {
      const firstRow = Array.from({ length: terminal.screen.rows }, (_, row) => row).find((row) =>
        terminal.screen.rowText(row).includes("Session usage"),
      );
      assert.ok(firstRow !== undefined, "Session usage heading is inside the viewport");
      await terminal.capture(phase, {
        firstRow: Math.max(0, firstRow - 1),
        lastRow: terminal.screen.rows,
      });
    };
    const inspect = async (terminal: PiTerminal, phase: string) => {
      await terminal.contains("↑ 1.2M ↓ 86.4K");
      await terminal.send("/session\r");
      await terminal.wait(
        () =>
          /Session usage.+Total tokens Input Output 1\.3M 1\.2M 86\.4K Activity/u.test(
            flat(terminal.text()),
          ),
        "Native /session did not show abbreviated extraction totals",
      );
      await terminal.wait(
        () =>
          /Activity 8 messages · 4 user · 3 assistant 0 tool calls · 0 results Cache warming idle · Inactive.+Transcript ID/u.test(
            flat(terminal.text()),
          ),
        "The native session summary did not show activity, warming, and transcript details",
      );
      await capture(terminal, phase);
    };
    const initial = new PiTerminal(terminalOptions);
    try {
      await initial.contains(seeded);
      for (const [index, prompt] of [
        "One quick check.",
        "A second check.",
        "A third check.",
      ].entries()) {
        await initial.send(`${prompt}\r`);
        if (index < 2) {
          await initial.contains(`↑ ${String((index + 1) * 10)} ↓ ${String((index + 1) * 5)}`);
        }
      }
      await initial.contains("💾 Memory updated");
      const review = flat(initial.text()).split("💾 Memory updated").at(-1) ?? "";
      assert.ok(review.includes("~ User Use 12-hour → 24-hour time in schedules."), review);
      assert.equal(review.split("time in schedules.").length, 2, review);
      assert.ok(review.includes("- User Send a daily email digest."), review);
      assert.ok(
        review.includes("+ Memory Confirm delivery times in the recipient's time zone."),
        review,
      );
      assert.ok(!review.includes(lesson) && !review.includes("No such note"), review);
      const start = Array.from({ length: initial.screen.rows }, (_, row) => row).find(
        (row) => initial.screen.rowText(row).trim() === "💾 Memory updated",
      );
      assert.ok(start !== undefined);
      await initial.capture("memory-changes", { firstRow: start - 1, lastRow: start + 5 });
      await inspect(initial, "origin-session");
    } finally {
      await initial.close();
    }
    const resumed = new PiTerminal(terminalOptions);
    try {
      await resumed.contains(seeded);
      await resumed.send("/memory changes\r");
      await resumed.contains("No automatic memory changes in this session.");
      await inspect(resumed, "resumed-session");
      await resumed.resize(38, 48);
      await resumed.wait(
        () => /Total tokens 1\.3M Input 1\.2M Output 86\.4K Activity/u.test(flat(resumed.text())),
        "Session usage did not reflow into labeled rows at narrow width",
      );
      await capture(resumed, "resumed-session");
    } finally {
      await resumed.close();
    }
    assert.equal(requests.filter((row) => row.case === sessionUsageCase && row.direct).length, 1);
    const recorded = SessionManager.open(session)
      .getEntries()
      .flatMap((entry) =>
        entry.type === "usage" && entry.kind === "memory_extraction"
          ? [entry.usage.totalTokens]
          : [],
      );
    assert.deepEqual(
      recorded,
      [1_320_952],
      "The session retained one exact, unrounded extraction count",
    );
  }

  try {
    await writeJson(join(agent, "models.json"), model.models);
    await writeJson(join(agent, "hermes-memory-config.json"), {
      skillsEnabled: false,
      standingInstructionsEnabled: false,
      nudgeInterval: 1,
      nudgeToolCalls: 100,
      reviewRecentMessages: 2,
      flushRecentMessages: 2,
      flushOnCompact: false,
      flushOnShutdown: false,
      autoConsolidate: false,
      reviewTransport: "direct",
      llmModelOverride: "other/tiny",
      llmFallbackModels: ["other/tiny"],
    });
    await exercise("disabled", first, ["A normal prompt with memory disabled."], {
      enabled: false,
    });
    await exercise("task-bound", first, ["A normal numbered task prompt."], { taskBound: true });
    await exercise(
      "capture",
      first,
      [
        "OLDWINDOWMARKER is a one-off instruction.",
        `Today only run ${oneoff}.`,
        `I always prefer ${personal}. We learned that ${lesson} For this repository, our convention is ${project}.`,
      ],
      { expectedNote: personal },
    );
    await exercise("related-situation", second, [relatedSituation]);
    await exercise("other-project", second, [
      `Probe recall ${personal}`,
      `Probe recall ${project}`,
      "Probe project write",
    ]);
    await exercise(
      "private",
      second,
      [
        `Probe recall ${personal}`,
        "One quick check.",
        "Check the next item as well.",
        `From now on, I prefer ${privatePreference}.`,
      ],
      { privateMode: true },
    );
    await exercise(
      "correct",
      first,
      [
        "Review how we normally work.",
        "Let's go over the approach.",
        `No, I prefer ${updated} instead of ${personal}.`,
      ],
      { expectedNote: updated },
    );
    await exercise(
      "project-correction",
      first,
      [
        "Review this repository's rules.",
        "Check how they apply.",
        `No, use ${projectCorrection} for this repository only.`,
      ],
      { reportedUsageModel: "tiny" },
    );
    await exercise("corrected", second, [`Probe recall ${updated}`, `Probe recall ${personal}`]);
    await exercise("forget", first, [`Probe forget ${updated}`]);
    await exercise("forgotten", second, [`Probe recall ${updated}`]);
    const before = memoryUsage();
    assert.equal(before.attempts, requests.filter(({ direct }) => direct).length);
    assert.ok(before.total >= 30);
    await exercise(
      "unreported",
      first,
      ["One-time instruction.", "Another temporary task.", "A final temporary task."],
      {
        expectedUnreported: before.missing + 1,
        expectedSessionTokens: 45,
      },
    );
    await exercise("usage", second, [], { inspectMemory: true });
    assert.deepEqual(memoryUsage(), {
      attempts: before.attempts + 1,
      missing: before.missing + 1,
      total: before.total,
    });

    const transient = ["One quick check.", "Next only for this task.", "Last check today."];
    await exercise("terra", first, transient, {
      extractionModel: terra,
      reportedUsageModel: terra,
    });
    const terraCalls = requests.filter((row) => row.case === "terra" && row.direct);
    assert.ok(
      terraCalls.length > 0 &&
        terraCalls.every(({ model, effort }) => model === terra && effort === "low"),
    );
    assert.deepEqual(memoryUsage(terra), {
      attempts: terraCalls.length,
      missing: 0,
      total: 15 * terraCalls.length,
    });
    await exercise("inherited-reasoning", first, transient, {
      leadModel: inherited,
      reportedUsageModel: inherited,
    });
    const inheritedCalls = requests.filter((row) => row.case === "inherited-reasoning");
    assert.ok(inheritedCalls.some(({ direct }) => direct));
    assert.ok(
      inheritedCalls.every(
        ({ model, effort, direct }) => model === inherited && effort === (direct ? "low" : "high"),
      ),
    );
    assert.deepEqual(memoryUsage(inherited), { attempts: 1, missing: 0, total: 15 });
    assert.ok(
      requests.filter(({ model }) => model === "tiny").every(({ effort }) => effort === undefined),
    );
    const failureNotices = await exercise("direct-failure", first, transient, {
      expectedWarning: "Memory auto-review failed. Direct:",
      expectedSelection: "fixture/tiny · reasoning off (lead model)",
      expectedFailure: "Fixture memory request rejected",
      expectedSessionTokens: 45,
    });
    assert.ok(
      failureNotices.some(
        (message) =>
          message.includes("Fixture memory request rejected") &&
          message.includes("Subprocess fallback is disabled"),
      ),
      failureNotices.join("\n"),
    );
    assert.ok(
      !failureNotices.some(
        (message) => message.includes("both transports") || message.includes("llmModelOverride"),
      ),
    );
    for (const selection of ["other-only", "other-endpoint", "tiny"]) {
      const label = `unavailable-${selection}`;
      await exercise(label, first, transient, {
        extractionModel: selection,
        expectedWarning: `fixture/${selection} is unavailable.`,
      });
      assert.ok(!requests.some((row) => row.case === label && row.direct), label);
    }
    const assignment = {
      provider: "memory-fixture",
      model: assigned,
      reasoning: "medium",
    } as const;
    await exercise("assigned", first, [...transient, ...transient], {
      extractionModel: "missing-legacy-model",
      extractionAssignment: assignment,
      reportedUsageModel: assigned,
      switchLead: { provider: "other", modelId: "tiny" },
      expectedSelection: `memory-fixture/${assigned} · reasoning medium (profile.memory)`,
    });
    const assignedCalls = requests.filter((row) => row.case === "assigned" && row.direct);
    assert.deepEqual(
      new Set(assignedCalls.map(({ phase }) => phase)),
      new Set(["initial", "switched"]),
    );
    for (const { model, effort, path, authorization } of assignedCalls) {
      assert.deepEqual(
        [model, effort, path, authorization],
        [assigned, "medium", "/memory/v1/responses", "Bearer memory-key"],
      );
    }
    assert.deepEqual(memoryUsage(assigned, "memory-fixture"), {
      attempts: assignedCalls.length,
      missing: 0,
      total: 15 * assignedCalls.length,
    });
    assert.deepEqual(
      requests.filter((row) => row.case === "assigned" && !row.direct).map(({ path }) => path),
      [
        "/v1/chat/completions",
        "/v1/chat/completions",
        "/v1/chat/completions",
        "/unexpected/v1/chat/completions",
        "/unexpected/v1/chat/completions",
        "/unexpected/v1/chat/completions",
      ],
    );
    const incompleteAssignment = { ...assignment, model: "assigned-extractor" };
    const rejectedAssignments = [
      [
        "unsupported-reasoning",
        { ...assignment, reasoning: "off" },
        `profile.memory.reasoning = "off". memory-fixture/${assigned} does not support off reasoning.`,
      ],
      [
        "disallowed-endpoint",
        { ...assignment, provider: "bedrock-mantle" },
        `profile.memory.provider = "bedrock-mantle". bedrock-mantle/${assigned} has an unsupported provider endpoint.`,
      ],
      [
        "unavailable-assignment",
        incompleteAssignment,
        `profile.memory.model = "assigned-extractor". memory-fixture/assigned-extractor is unavailable. Check the Pi model registry. Did you mean "${assigned}"?`,
      ],
    ] as const;
    for (const [label, selection, expectedStartupError] of rejectedAssignments) {
      await exercise(label, first, [], { extractionAssignment: selection, expectedStartupError });
      assert.ok(!requests.some((row) => row.case === label), label);
    }
    await exercise("invalid-memory-changed-during-launch", first, [], {
      extractionAssignment: incompleteAssignment,
      replaceMemoryModelDuringStartup: assigned,
      expectedStartupError: 'profile.memory.model = "assigned-extractor"',
    });
    await exercise("valid-memory-changed-during-launch", first, [], {
      extractionAssignment: assignment,
      replaceMemoryModelDuringStartup: incompleteAssignment.model,
      expectedSelection: `memory-fixture/${assigned} · reasoning medium (profile.memory)`,
    });
    assert.ok(
      (
        await run(studio, ["lead", "--", "--list-models", assigned, "--offline"], {
          cwd: first,
          env,
        })
      ).includes(assigned),
      "Model listing must work with an invalid Studio memory assignment",
    );

    await exercise("invalid-disabled-memory", first, [], {
      extractionAssignment: incompleteAssignment,
      enabled: false,
    });
    await exercise("invalid-private-memory", first, [], {
      extractionAssignment: incompleteAssignment,
      privateMode: true,
    });
    await exercise("invalid-task-bound-memory", first, [], {
      extractionAssignment: incompleteAssignment,
      taskBound: true,
    });

    const settings = await readFile(config, "utf8");
    await writeFile(
      config,
      settings.replace(
        '[profile.lead]\nprovider = "fixture"\nmodel = "tiny"',
        '[profile.lead]\nprovider = "fixture"\nmodel = "missing"',
      ),
    );
    await assert.rejects(
      run(studio, [], { cwd: first, env }),
      /profile\.lead\.model = "missing". fixture\/missing is unavailable/u,
    );
    const unauthenticated = `unauthenticated/${assigned} has no configured credentials.`;
    await exercise("unauthenticated-assignment", first, transient, {
      extractionAssignment: { ...assignment, provider: "unauthenticated" },
      expectedWarning: unauthenticated,
      expectedSelection: unauthenticated,
    });
    assert.ok(!requests.some((row) => row.case === "unauthenticated-assignment" && row.direct));

    assert.ok(
      requests
        .filter(({ direct }) => !direct)
        .every((row) => row.model === (row.case === "inherited-reasoning" ? inherited : "tiny")),
    );
    const captured = requests.filter((row) => row.case === "capture" && row.direct);
    assert.ok(captured.some(({ payloadTokens }) => !payloadTokens.includes("OLDWINDOWMARKER")));
    assert.ok(captured.some(({ payloadTokens }) => payloadTokens.includes("ASSISTANTMARKER")));
    assert.ok(
      requests
        .filter((row) => row.case !== "assigned")
        .every(
          (row) =>
            row.path ===
            (row.case === "inherited-reasoning" ? "/v1/responses" : "/v1/chat/completions"),
        ),
    );
    assert.ok(toolResult("other-project", `${personal} is a personal preference`));
    assert.ok(toolResult("other-project", `No memories found matching "${project}"`));
    assert.ok(toolResult("other-project", "Project memory is not available"));
    assert.ok(toolResult("related-situation", lesson));
    assert.ok(
      requests.some(
        (row) =>
          row.case === "project-correction" &&
          row.direct &&
          row.payloadTokens.includes(projectCorrection),
      ),
    );
    assert.ok(
      requests.filter(({ direct }) => direct).every(({ sharedGuidance }) => sharedGuidance),
    );
    assert.ok(
      !requests.some(
        ({ redirectsProjectFacts, invitesProjectNotes }) =>
          redirectsProjectFacts || invitesProjectNotes,
      ),
    );
    for (const label of ["disabled", "private", "task-bound"]) {
      const relevant = requests.filter((row) => row.case === label);
      assert.ok(
        relevant.length > 0 &&
          !relevant.some(
            ({ direct, memoryPolicy, availableTools }) =>
              direct ||
              memoryPolicy ||
              availableTools.some(
                (name) => name.startsWith("memory_") || name === "session_search",
              ),
          ),
        label,
      );
    }
    assert.ok(toolResult("corrected", `${updated} is the preferred workflow`));
    assert.ok(toolResult("corrected", `No memories found matching "${personal}"`));
    assert.ok(toolResult("forget", '"success":true'));
    assert.ok(toolResult("forgotten", `No memories found matching "${updated}"`));
    assert.equal(existsSync(join(agent, "projects-memory")), false);
    assert.equal((await stat(memory)).mode & 0o777, 0o700);
    const database = new Database(join(memory, "sessions.db"), { readonly: true });
    try {
      assert.deepEqual(database.query('SELECT count(*) AS "count" FROM sessions').get(), {
        count: 0,
      });
      assert.deepEqual(database.query("SELECT target, project, content FROM memories").all(), [
        { target: "memory", project: null, content: lesson },
      ]);
    } finally {
      database.close();
    }
    for (const entry of (await readdir(memory)).filter((name) => name.endsWith(".md"))) {
      assert.ok(!(await Bun.file(join(memory, entry)).text()).includes(projectCorrection), entry);
    }
    await checkSessionTotals();
    const lateAgent = join(directory, "late-agent");
    const lateConfig = join(directory, "late-studio.toml");
    await mkdir(lateAgent);
    await writeJson(join(lateAgent, "hermes-memory-config.json"), {
      nudgeInterval: 1,
      flushOnShutdown: false,
      flushOnCompact: false,
    });
    await writeFile(lateConfig, "[personalMemory]\nenabled = true\n");
    await run(
      process.execPath,
      [
        "--no-env-file",
        `--config=${join(packageRoot, "resources/bunfig.toml")}`,
        join(packageRoot, "acceptance/personal-memory-shutdown.mjs"),
      ],
      {
        env: { ...env, PI_CODING_AGENT_DIR: lateAgent, STUDIO_CONFIG: lateConfig },
        timeout: 15000,
      },
    );
    console.log(
      "Studio personal memory capture, recall, correction, forgetting, privacy, token accounting, inherited reasoning, explicit model assignment, Terra routing, and direct-failure diagnostics passed.",
    );
  } finally {
    await model.close();
  }
}

const directory = await temporary("studio-personal-memory-");
try {
  await check(directory);
  await checkMemoryRendering(directory);
} finally {
  await rm(directory, { recursive: true, force: true });
}
