import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { attemptSchema } from "../execution/interactive-attempts.ts";
import { processFailure } from "../process.ts";
import { beadSchema } from "../tasks/service-contracts.ts";
import type { BeadsHttpSource } from "./beads-http-fixture.ts";
import { admittedModel, alternateModel } from "./local_provider.ts";
import { ZellijPty } from "./zellij-pty.ts";
import { ZellijTerminal, type Pane } from "./zellij-terminal.ts";

const exec = promisify(execFile);
export const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
export const shell = (args: string[]): string => args.map(quote).join(" ");
export const saveJson = async (path: string, value: unknown): Promise<void> => {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
};
export const scenarioSchema = z.enum([
  "accepted",
  "failed-check",
  "changed-brief",
  "lead-plan",
  "lead-plan-refinement",
  "socrates",
  "socrates-ready",
  "assignment-input",
  "interactive-dispatch",
  "supervision",
]);

export type Scenario = z.infer<typeof scenarioSchema>;

export interface RunOptions {
  root: string;
  work: string;
  repository: string;
  bd: string;
  beads: BeadsHttpSource;
  scenario: Scenario | undefined;
  output: string | undefined;
  codexAuth: string | undefined;
}

export interface Allocation {
  task_id: string;
  path: string;
}

const taskSnapshot = z.object({ projectId: z.string(), task: beadSchema, attempt: attemptSchema });

export type TaskSnapshot = z.infer<typeof taskSnapshot>;

export interface Report {
  runtime: string;
  submission: string;
  paseo: string;
  session: string;
  cases: Array<{ scenario: Scenario; bead: string; evidence: TaskSnapshot }>;
  artifacts: string;
  outcome: "passed" | "failed";
  cleanup: "pending" | "confirmed";
  registered_process?: string;
  registered_pane?: Pane;
  assignment_input?: { session: string; tab: number; pane: number; requests: number };
  interactive_dispatch?: Record<string, unknown>;
}

export function beneath(path: string, parent: string): boolean {
  const rest = relative(parent, path);
  return rest !== "" && rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}

export class Fixture {
  readonly driver: string;
  readonly name: string;
  readonly artifacts: string;
  readonly home: string;
  readonly agent: string;
  readonly state: string;
  readonly configuration: string;
  readonly guard: string;
  readonly env: NodeJS.ProcessEnv;
  readonly allocations: Allocation[] = [];
  cleanupUncertain = false;
  private copiedAuthPath: string | undefined;
  readonly sentinels: Record<string, string>;
  private readonly binary: string;
  readonly manager: string;

  constructor(
    readonly options: RunOptions,
    runtime: string,
    inherited: NodeJS.ProcessEnv,
    private readonly signal: AbortSignal,
  ) {
    const binary = Bun.which("zellij");
    const manager = Bun.which("stagehand");
    assert.ok(
      binary !== null && manager !== null,
      "Install native zellij and Stagehand before acceptance",
    );
    this.binary = binary;
    this.manager = manager;
    const { work } = options;
    const fixtureId = work.split(sep).at(-1) ?? "fixture";
    this.name = `pi-local-${fixtureId}`;
    this.driver = join(options.root, "scripts/indie");
    this.home = join(work, "pi-home");
    this.agent = join(work, "agent");
    this.state = join(work, "journal");
    this.configuration = join(work, "driver.json");
    this.guard = join(work, "guard");
    this.artifacts =
      options.output === undefined ? join(work, "evidence") : join(options.output, fixtureId);
    this.sentinels = {
      paseo: join(work, "unexpected-paseo"),
      zellij: join(work, "unexpected-zellij-subprocess"),
    };
    this.env = {
      ...Object.fromEntries(
        [
          "LANG",
          "LC_ALL",
          "LC_CTYPE",
          "TZ",
          "DOLT_ROOT_PATH",
          "DOLT_CLI_NO_UPDATE_CHECK",
          "DOLT_DISABLE_EVENT_FLUSH",
          "DO_NOT_TRACK",
          "BD_DISABLE_METRICS",
          "BD_DISABLE_EVENT_FLUSH",
          "GIT_CONFIG_GLOBAL",
          "GIT_CONFIG_NOSYSTEM",
          "GITHUB_ACTIONS",
        ].flatMap((key) => (inherited[key] === undefined ? [] : [[key, inherited[key]]])),
      ),
      HOME: this.home,
      SHELL: "/bin/sh",
      PS1: "local-run-ready> ",
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      XDG_CONFIG_HOME: join(this.home, ".config"),
      XDG_CACHE_HOME: join(this.home, ".cache"),
      XDG_DATA_HOME: join(this.home, ".local/share"),
      XDG_STATE_HOME: join(this.home, ".local/state"),
      XDG_RUNTIME_DIR: runtime,
      ZELLIJ_SOCKET_DIR: runtime,
      TMPDIR:
        options.scenario === "interactive-dispatch" || options.scenario === "supervision"
          ? work
          : join(work, "tmp"),
      PATH: `${this.guard}:${inherited["PATH"] ?? ""}`,
      PI_CODING_AGENT_DIR: this.agent,
      STUDIO_CONFIG: this.configuration,
      STUDIO_STATE_DIR: this.state,
      PUBLISHER_STATE: join(work, "pub"),
      PI_SKIP_VERSION_CHECK: "1",
      PI_TELEMETRY: "0",
      PASEO_HOME: join(work, "paseo-unavailable"),
      PASEO_URL: "http://127.0.0.1:9",
      PASEO_ENDPOINT: "ws://127.0.0.1:9",
    };
  }

  async prepare(port: number): Promise<void> {
    const { options } = this;
    for (const directory of [
      this.home,
      join(options.work, "tmp"),
      this.agent,
      this.guard,
      this.artifacts,
    ]) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
    }
    const zellij = join(this.home, ".config/zellij");
    await mkdir(zellij, { recursive: true });
    await writeFile(
      join(zellij, "config.kdl"),
      'default_shell "/bin/sh"\nshow_startup_tips false\non_force_close "quit"\n',
    );
    for (const [command, sentinel] of Object.entries(this.sentinels)) {
      await writeFile(
        join(this.guard, command),
        `#!/bin/sh\nprintf '%s\\n' "$*" >> ${quote(sentinel)}\nexit 99\n`,
        {
          mode: 0o755,
        },
      );
    }
    const settings: Record<string, unknown> = { packages: [options.root] };
    if (options.scenario === "supervision") {
      assert.ok(
        options.codexAuth !== undefined && existsSync(options.codexAuth),
        "A signed-in Codex CLI is required",
      );
      const {
        tokens: { access_token: access },
      } = z
        .object({ tokens: z.object({ access_token: z.string().min(1) }) })
        .parse(JSON.parse(await readFile(options.codexAuth, "utf8")));
      const claims = access.split(".")[1];
      assert.ok(claims !== undefined, "Invalid Codex access token");
      const { exp } = z
        .object({ exp: z.number() })
        .parse(JSON.parse(Buffer.from(claims, "base64url").toString()));
      assert.ok(
        exp * 1000 > Date.now() + 450_000,
        "The Codex access token is too close to expiry for this run",
      );
      const path = join(this.agent, "auth.json");
      const auth = await open(path, "wx", 0o600);
      this.copiedAuthPath = path;
      try {
        await auth.writeFile(
          JSON.stringify({
            "openai-codex": { type: "oauth", access, expires: exp * 1000, refresh: "" },
          }),
        );
      } finally {
        await auth.close();
      }
      Object.assign(settings, { theme: "sage-midnight", quietStartup: true });
    } else {
      await saveJson(join(this.agent, "models.json"), {
        providers: Object.fromEntries(
          [admittedModel, alternateModel].map((model) => [model.provider, model.settings(port)]),
        ),
      });
    }

    if (
      options.scenario === "socrates" ||
      options.scenario === "socrates-ready" ||
      options.scenario === "assignment-input" ||
      options.scenario === "interactive-dispatch"
    ) {
      Object.assign(settings, { theme: "sage-midnight", quietStartup: true });
    }

    await saveJson(join(this.agent, "settings.json"), settings);
    const role = {
      provider: admittedModel.provider,
      model: admittedModel.id,
      reasoning: options.scenario === "supervision" ? "minimal" : "off",
    };
    await saveJson(this.configuration, {
      beadsService: options.beads,
      integrations: {
        zellij: { enabled: true },
        worktrees: { enabled: true },
        publisher: { enabled: true },
      },
      profile: Object.fromEntries(
        ["lead", "worker", "reviewer", "explorer"].map((name) => [name, role]),
      ),
    });
    await writeFile(join(options.repository, ".gitignore"), ".beads/\n.worktrees/\n");
    await writeFile(
      join(options.repository, "README.md"),
      "Disposable native Pi acceptance repository.\n",
    );
    await writeFile(
      join(options.repository, "highlight-fixture.ts"),
      'const sedMarker: number = 42;\nconst rgMarker: string = "fixture";\n',
    );
    await this.execute(["git", "add", ".gitignore", "README.md", "highlight-fixture.ts"]);
    await this.execute([
      "git",
      "-c",
      "user.name=Acceptance",
      "-c",
      "user.email=acceptance@example.invalid",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-qm",
      "Initialize fixture",
    ]);
    await this.execute(["git", "branch", "-M", "main"]);
  }

  async execute(
    [command, ...args]: string[],
    options: { cwd?: string; check?: boolean; env?: NodeJS.ProcessEnv } = {},
  ) {
    assert.ok(command !== undefined, "Missing fixture executable");
    try {
      const result = await exec(command, args, {
        cwd: options.cwd ?? this.options.repository,
        env: { ...this.env, ...options.env },
        timeout: 30000,
        maxBuffer: 4 * 1024 * 1024,
      });
      return { code: 0, ...result };
    } catch (error) {
      const failure = processFailure(error);
      if (options.check !== false) {
        throw new Error(
          `Fixture command failed: ${shell([command, ...args])}\n${failure.stdout ?? ""}\n${failure.stderr ?? failure.message}`,
          { cause: error },
        );
      }

      return {
        code: typeof failure.code === "number" ? failure.code : -1,
        stdout: failure.stdout ?? "",
        stderr: failure.stderr ?? "",
      };
    }
  }

  async fresh(bead: string): Promise<TaskSnapshot> {
    const { stdout } = await this.execute([this.driver, "tasks", bead, "--json"]);
    return taskSnapshot.parse(JSON.parse(stdout));
  }

  async task(bead: string) {
    const { stdout } = await this.execute([this.driver, "tasks", bead, "--json"]);
    return z.object({ task: beadSchema }).parse(JSON.parse(stdout)).task;
  }

  async updateBead(bead: string, field: string, value: string): Promise<void> {
    await this.execute([this.options.bd, "--sandbox", "update", bead, field, value]);
  }

  async startTerminal(): Promise<ZellijTerminal> {
    const pty = new ZellijPty(this.binary, this.env, this.name, 120, { signal: this.signal });
    try {
      return new ZellijTerminal(pty, this.options.root, this.env);
    } catch (error) {
      await pty.terminate();
      throw error;
    }
  }

  async checkSentinels(): Promise<void> {
    for (const [command, sentinel] of Object.entries(this.sentinels)) {
      if (!existsSync(sentinel)) {
        continue;
      }

      const invocation = await readFile(sentinel, "utf8");
      // The dispatch journey runs the supervisor while the initial detached-session probe is blocked by the fixture.
      if (
        this.options.scenario === "interactive-dispatch" &&
        command === "zellij" &&
        (/^(?:list-sessions --short\n)+$/u.test(invocation) ||
          /^attach --create-background studio-runtime-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\n$/u.test(
            invocation,
          ))
      ) {
        continue;
      }

      throw new Error(`Unexpected integration invocation: ${invocation}`);
    }
  }

  async pruneWorktrees(): Promise<void> {
    const { stdout } = await this.execute([this.manager, "status", "--json"]);
    const known = new Set(this.allocations.map(({ task_id }) => task_id));
    const base = join(await realpath(this.options.repository), ".worktrees");
    const {
      result: { tasks },
    } = z
      .object({
        result: z.object({
          tasks: z.array(
            z.object({
              id: z.string(),
              path: z.string(),
              agent: z.string(),
              owner_id: z.string().optional(),
            }),
          ),
        }),
      })
      .parse(JSON.parse(stdout));
    for (const task of tasks) {
      if (
        !known.has(task.id) &&
        existsSync(task.path) &&
        beneath(await realpath(task.path), base)
      ) {
        this.allocations.push({ task_id: task.id, path: task.path });
      }
    }
    for (const allocation of this.allocations) {
      const { task_id, path } = allocation;
      if (!existsSync(path)) {
        continue;
      }

      assert.ok(
        beneath(await realpath(path), base),
        `Refusing cleanup outside the fixture: ${path}`,
      );
      assert.equal(
        (
          await this.execute(["git", "status", "--porcelain", "--untracked-files=all"], {
            cwd: path,
          })
        ).stdout,
        "",
      );
      assert.equal(
        (
          await this.execute(["git", "ls-files", "--others", "--ignored", "--exclude-standard"], {
            cwd: path,
          })
        ).stdout,
        "",
      );
      if (this.options.scenario === "supervision") {
        continue;
      }

      const task = tasks.find((candidate) => candidate.id === task_id);
      assert.ok(task, `Missing fixture task: ${task_id}`);
      await this.execute([this.manager, "finish", path, "--json"], {
        env: { WORKTREE_AGENT: task.agent, WORKTREE_OWNER_ID: task.owner_id ?? "" },
      });
      assert.equal(existsSync(path), false, `Fixture worktree still exists: ${path}`);
    }
  }

  async removeCopiedAuth(): Promise<void> {
    if (this.copiedAuthPath !== undefined) {
      await rm(this.copiedAuthPath, { force: true });
    }
  }
}
