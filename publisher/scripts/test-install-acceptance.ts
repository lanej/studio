import { mkdtemp, mkdir, writeFile, readFile, lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { schedulerClient } from "../src/client.js";
import { runtimeLifecycle } from "../src/lifecycle-rpc.js";
import { randomUUID } from "node:crypto";

const { values } = parseArgs({
  options: { start: { type: "boolean" } },
  args: process.argv.slice(2),
});
const ResultSchema = Type.Object(
  {
    installed: Type.Literal(true),
    started: Type.Boolean(),
    serviceManager: Type.Union([
      Type.Literal("launchd"),
      Type.Literal("systemd"),
      Type.Literal("manual"),
    ]),
    service: Type.String(),
    servicePath: Type.String(),
    manualCommand: Type.Optional(Type.String()),
    state: Type.String(),
  },
  { additionalProperties: true },
);

type Result = Static<typeof ResultSchema>;

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

async function command(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(args, { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

const home = await mkdtemp("/tmp/om-install-"),
  state = join(home, "state"),
  codex = join(home, "codex"),
  config = join(home, "config");
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PUBLISHER_STATE: state,
  CODEX_HOME: codex,
  XDG_CONFIG_HOME: config,
};
delete env["PROJECT_UPDATE_OPERATION_DIR"];
delete env["PROJECT_UPDATE_RUN_ID"];
const start = values.start === true;
if (!start && process.platform === "linux") {
  env["XDG_RUNTIME_DIR"] = join(home, "absent-runtime");
  env["DBUS_SESSION_BUS_ADDRESS"] = "unix:path=" + join(home, "absent-user-bus");
}

let foreground: ReturnType<typeof Bun.spawn> | undefined,
  installed: Result | undefined,
  stopped = false,
  startupAttempted = false,
  restorePaused: boolean | undefined;

async function invokeInstaller(): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  const args = [
    process.execPath,
    "scripts/install-local.ts",
    "--home",
    home,
    "--codex",
    ...(!start && process.platform !== "linux" ? ["--no-start"] : []),
  ];
  return command(args, env);
}

async function install(): Promise<Result> {
  const result = await invokeInstaller();
  assert(result.code === 0, `Installer failed: ${result.stderr}`);
  const value: unknown = JSON.parse(result.stdout.trim());
  assert(Check(ResultSchema, value), "Invalid installer result");
  return value;
}

async function ready(): Promise<void> {
  const until = Date.now() + 10000;
  while (Date.now() < until) {
    try {
      await schedulerClient(state).getSnapshot({}, { timeoutMs: 500 });
      return;
    } catch {
      await new Promise<void>((done) => {
        setTimeout(done, 100);
      });
    }
  }
  throw new Error("Installed coordinator API did not become ready");
}

try {
  if (!start && process.platform === "linux") {
    const probe = await command(["systemctl", "--user", "show-environment"], env);
    assert(probe.code !== 0, "Unavailable-manager fixture unexpectedly reached a user manager");
  }

  if (start) {
    const preflight =
      process.platform === "linux"
        ? await command(["systemctl", "--user", "cat", "publisher.service"], env)
        : await command(
            ["/bin/launchctl", "print", `gui/${String(process.getuid?.())}/com.lanej.publisher`],
            env,
          );
    assert(
      preflight.code !== 0,
      "Preserve the existing Publisher user service; acceptance requires a disposable user",
    );
  }

  await mkdir(codex, { recursive: true });
  const hooks = join(codex, "hooks.json");
  await writeFile(
    hooks,
    JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "echo unrelated-fixture" }] }],
      },
    }),
  );
  startupAttempted = start;
  installed = await install();
  let privateRuntime = false;
  try {
    await lstat(join(home, ".local/share/publisher/runtime"));
    privateRuntime = true;
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") {
      throw error;
    }
  }
  assert(!privateRuntime, "Installer copied a private Bun runtime");
  const launcher = join(home, ".local/bin/publisher");
  const help = await command([launcher, "--help"], env);
  assert(help.code === 0, `Shared-runtime launcher failed: ${help.stderr}`);
  const skill = await command([launcher, "skill"], env);
  assert(
    skill.code === 0 && skill.stdout.includes("publisher skill review"),
    `Installed skill failed: ${skill.stderr}`,
  );
  const agentHelp = await command([launcher, "--agent", "--help"], env);
  assert(
    agentHelp.code === 0 && agentHelp.stdout === skill.stdout,
    `Installed agent help failed: ${agentHelp.stderr}`,
  );
  for (const topic of ["publication", "review", "merge"]) {
    const guide = await command([launcher, "skill", topic], env);
    assert(
      guide.code === 0 && guide.stdout.startsWith("# "),
      `Installed ${topic} topic failed: ${guide.stderr}`,
    );
  }
  const missing = await command([launcher, "--help"], {
    ...env,
    PATH: join(home, "absent-bin"),
  });
  assert(
    missing.code !== 0 && missing.stderr.includes("requires Bun"),
    "Launcher did not require environment Bun",
  );
  if (start && process.platform === "linux") {
    assert(installed.started, "Linux user-manager acceptance did not start a service");
  }

  if (!installed.started) {
    assert(installed.manualCommand !== undefined, "No runnable manual startup command");
    foreground = Bun.spawn(["/bin/sh", "-c", "exec " + installed.manualCommand], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
  }

  await ready();
  const first = await readFile(hooks, "utf8");
  assert(first.includes("echo unrelated-fixture"), "Unrelated hook lost");
  const refused = await invokeInstaller();
  assert(refused.code === 3, `Unbound live-owner install was not refused: ${refused.stderr}`);
  await ready();
  assert((await readFile(hooks, "utf8")) === first, "Refused install changed hook definitions");
  if (foreground !== undefined) {
    foreground.kill("SIGTERM");
    const code = await foreground.exited;
    assert(code === 0 || code === 143, "Owned foreground coordinator did not retire");
    foreground = undefined;
  } else {
    const original = await runtimeLifecycle(state, { action: "inventory" });
    const target = original.targets[0],
      operation = randomUUID();
    restorePaused = target.scheduler_paused;
    const checkpoint = await runtimeLifecycle(state, {
      action: "checkpoint",
      expectedNativeId: target.process.native_id,
      runId: operation,
    });
    assert(
      checkpoint.targets[0].checkpoint?.state === "confirmed",
      "Owned managed coordinator refused checkpoint",
    );
    const directory = join(home, "operation");
    await mkdir(directory, { mode: 0o700 });
    await writeFile(join(directory, "octo-manager-inventory.json"), JSON.stringify(original), {
      mode: 0o600,
    });
    env["PROJECT_UPDATE_OPERATION_DIR"] = directory;
    env["PROJECT_UPDATE_RUN_ID"] = operation;
  }

  installed = await install();
  if (!installed.started) {
    assert(installed.manualCommand !== undefined, "Rerun has no manual startup command");
    foreground = Bun.spawn(["/bin/sh", "-c", "exec " + installed.manualCommand], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
  }

  await ready();
  if (env["PROJECT_UPDATE_RUN_ID"] !== undefined) {
    assert(restorePaused !== undefined, "Original scheduler state unavailable");
    const restored = await runtimeLifecycle(state, { action: "inventory" });
    const target = restored.targets[0];
    const result = await runtimeLifecycle(state, {
      action: "restore",
      expectedNativeId: target.process.native_id,
      runId: env["PROJECT_UPDATE_RUN_ID"],
      expectedIdentity: target.running_identity ?? "",
      restorePaused,
    });
    assert(
      result.targets[0].ready && result.targets[0].scheduler_paused === restorePaused,
      "Owned managed coordinator did not restore scheduler state",
    );
  }

  assert((await readFile(hooks, "utf8")) === first, "Rerun duplicated or changed hook definitions");
  console.log(
    JSON.stringify({
      platform: process.platform,
      serviceManager: installed.serviceManager,
      started: installed.started,
      apiReady: true,
      hooksPreserved: true,
    }),
  );
} finally {
  try {
    if (foreground !== undefined) {
      foreground.kill("SIGTERM");
      const code = await foreground.exited;
      stopped = code === 0 || code === 143;
    } else if (startupAttempted || installed?.started === true) {
      const stop =
        process.platform === "linux"
          ? await command(["systemctl", "--user", "disable", "--now", "publisher.service"], env)
          : await command(
              [
                "/bin/launchctl",
                "bootout",
                `gui/${String(process.getuid?.())}/com.lanej.publisher`,
              ],
              env,
            );
      stopped = stop.code === 0;
    } else {
      stopped = true;
    }
  } finally {
    if (stopped) {
      await rm(home, { recursive: true, force: true });
    } else {
      console.error("Retained installer acceptance fixture: " + home);
    }
  }
}
