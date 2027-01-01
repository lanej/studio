import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { AgentRole, DefaultProvider, ReasoningLevel } from "../config.ts";
import { run } from "../process.ts";
import { coldReadInstructions } from "../reviewer/contract.ts";
import { PiEvent } from "../integrations/pi-contract.ts";

import { piExecutable } from "../execution/interactive-launch.ts";

enum Scenario {
  Complete = "complete",
  LostAllocation = "--lost-allocation",
  AbsentAllocation = "--absent-allocation",
  StatusError = "--status-error",
  UnconfirmedExit = "--unconfirmed-exit",
  Cancel = "--cancel",
  Research = "--research",
}

enum RpcCommand {
  Prompt = "prompt",
  Abort = "abort",
}

const root = fileURLToPath(new URL("../", import.meta.url));
const requestSchema = z.object({
  model: z.enum(AgentRole),
  messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })).default([]),
});
const eventSchema = z.looseObject({
  id: z.string().optional(),
  type: z.string(),
  success: z.boolean().optional(),
  message: z.object({ isError: z.boolean().optional() }).optional(),
});
const attemptSchema = z.object({
  id: z.string(),
  state: z.string(),
  role: z.enum(AgentRole),
  reasoning: z.enum(ReasoningLevel),
  purpose: z.literal("research").optional(),
  discovery: z.uuid().optional(),
  source: z.string(),
  worktree: z.object({ path: z.string(), owner_id: z.string() }).optional(),
  session: z.string().optional(),
  sessionFile: z.string().optional(),
});
const childReadReceiptSchema = z.object({
  type: z.literal("message"),
  message: z.object({
    role: z.literal("toolResult"),
    toolName: z.literal("read"),
    content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
  }),
});

type ModelRequest = z.infer<typeof requestSchema>;

type DelegatedRole = AgentRole.Explorer | AgentRole.Reviewer;

const toolNames = (request: ModelRequest) => request.tools.map((tool) => tool.function.name);
const settledEvent: string = PiEvent.AgentSettled;
const costs = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function bounded<T>(operation: Promise<T>, reason: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(reason));
    }, 30_000);
  });

  return Promise.race([operation, deadline]).finally(() => {
    clearTimeout(timer);
  });
}

function fixtureProvider(scenario: Scenario, role: DelegatedRole) {
  const requests: ModelRequest[] = [];
  let markChildStarted: (() => void) | undefined;
  const childStarted = new Promise<void>((resolve) => {
    markChildStarted = resolve;
  });
  let failure: unknown;

  async function reply(incoming: IncomingMessage, response: ServerResponse) {
    incoming.setEncoding("utf8");
    let body = "";
    for await (const chunk of incoming) {
      body += z.string().parse(chunk);
    }
    const request = requestSchema.parse(JSON.parse(body));
    requests.push(request);
    if (request.model === AgentRole.Explorer && scenario === Scenario.Cancel) {
      markChildStarted?.();
      // The RPC abort should disconnect this pending model request.
      return;
    }

    const turn = request.messages.findLastIndex((message) => message.role === "user");
    const hasResult = request.messages.slice(turn + 1).some((message) => message.role === "tool");
    const call = hasResult
      ? undefined
      : request.model === AgentRole.Lead
        ? {
            name: "spawn_agent",
            arguments: JSON.stringify({
              role,
              ...(scenario === Scenario.Research ? { purpose: "research" } : {}),
              brief:
                scenario === Scenario.Research
                  ? "What evidence in fixture.txt supports the claim that the committed snapshot differs from uncommitted edits?"
                  : "Read fixture.txt",
            }),
          }
        : { name: "read", arguments: JSON.stringify({ path: "fixture.txt" }) };
    const useTool = call !== undefined && toolNames(request).includes(call.name);
    const delta = useTool
      ? {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: `call_${request.model}`,
              type: "function",
              function: call,
            },
          ],
        }
      : { role: "assistant", content: "finished" };
    const chunk = {
      id: "fixture",
      object: "chat.completion.chunk",
      created: 1,
      model: request.model,
      choices: [{ index: 0, delta, finish_reason: useTool ? "tool_calls" : "stop" }],
    };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  }

  const server = createServer((incoming, response) => {
    reply(incoming, response).catch((error: unknown) => {
      failure = error;
      response.writeHead(400).end();
    });
  });

  return {
    server,
    requests,
    childStarted,
    get failure() {
      return failure;
    },
  };
}

async function exercise(scenario: Scenario, fixture: string, role: DelegatedRole) {
  const provider = fixtureProvider(scenario, role);
  const allocationFailed =
    scenario === Scenario.LostAllocation ||
    scenario === Scenario.AbsentAllocation ||
    scenario === Scenario.StatusError ||
    scenario === Scenario.UnconfirmedExit;
  try {
    await new Promise<void>((resolve, reject) => {
      provider.server.once("error", reject);
      provider.server.listen(0, "127.0.0.1", resolve);
    });
    const address = provider.server.address();
    assert.ok(address !== null && typeof address !== "string");
    const repo = join(fixture, "repo");
    const agent = join(fixture, "agent");
    const config = join(fixture, "config.json");
    const state = join(fixture, "state");
    const env = Object.assign(
      Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !/^(GIT_|PI_|WORKTREE_)/.test(key)),
      ),
      {
        HOME: fixture,
        PI_CODING_AGENT_DIR: agent,
        STUDIO_CONFIG: config,
        PI_TELEMETRY: "0",
        PI_SKIP_VERSION_CHECK: "1",
        XDG_STATE_HOME: state,
        XDG_CONFIG_HOME: join(fixture, "config"),
        XDG_CACHE_HOME: join(fixture, "cache"),
      },
    );
    await mkdir(repo);
    const command = (exe: string, args: string[]) =>
      run(exe, args, { cwd: repo, env, timeout: 30_000 });
    let fixtureManager: string | undefined;
    if (allocationFailed) {
      const manager = (await command("sh", ["-c", "command -v stagehand"])).trim();
      assert.ok(manager.startsWith("/"));
      fixtureManager = manager;
      const bin = join(fixture, "bin");
      await mkdir(bin);
      await writeFile(
        join(bin, "stagehand"),
        `#!/usr/bin/env bun
const { spawnSync } = require("node:child_process");
const { existsSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const manager = ${JSON.stringify(manager)};
const scenario = ${JSON.stringify(scenario)};
const marker = ${JSON.stringify(join(bin, "created"))};
if (args[0] === "create" && !existsSync(marker)) {
  writeFileSync(marker, "attempted");
  if (scenario === "--lost-allocation") {
    const created = spawnSync(manager, args, { stdio: ["inherit", "ignore", "inherit"] });
    if (created.status !== 0) process.exit(2);
  }
  if (scenario === "--unconfirmed-exit") process.kill(process.pid, "SIGKILL");
  console.error("fixture create receipt unavailable");
  process.exit(1);
}
if (args[0] === "status") {
  if (args.length !== 3 || args[1] !== "--owner-id") process.exit(2);
  if (scenario === "--status-error") {
    process.stdout.write(JSON.stringify({ schema_version: 1, command: "status", result: {
      complete: false, owner_id: args[2], tasks: [{
        owner_id: args[2], state: "uncertain", agent: "pi", observation: "unknown",
        observation_error: "fixture owner lookup unavailable", observed_path: null, observed_branch: null
      }]
    }}));
    process.exit(1);
  }
  const scoped = spawnSync(manager, args, { encoding: "utf8" });
  if (scoped.status !== 2) {
    process.stdout.write(scoped.stdout);
    process.stderr.write(scoped.stderr);
    process.exit(scoped.status ?? 1);
  }
  // Hosted acceptance still runs with the released manager. Adapt only this isolated fixture.
  const legacy = spawnSync(manager, ["status", "--json"], { encoding: "utf8" });
  if (legacy.status !== 0) process.exit(74);
  const output = JSON.parse(legacy.stdout);
  output.result.owner_id = args[2];
  output.result.tasks = output.result.tasks.filter(task => task.owner_id === args[2]);
  process.stdout.write(JSON.stringify(output));
  process.exit(0);
}
const result = spawnSync(manager, args, { stdio: "inherit" });
process.exit(result.status ?? 1);
`,
        { mode: 0o755 },
      );
      env["PATH"] = `${bin}${delimiter}${env["PATH"] ?? ""}`;
    }

    await command("git", ["init", "-q"]);
    await writeFile(join(repo, ".gitignore"), ".worktrees/\n");
    await writeFile(join(repo, "fixture.txt"), "committed fixture evidence\n");
    await writeFile(join(fixture, "outside.txt"), "outside fixture\n");
    await symlink(join(fixture, "outside.txt"), join(repo, "outside"));
    await command("git", ["add", "."]);
    await command("git", [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "Fixture",
    ]);
    const source = (await command("git", ["rev-parse", "HEAD"])).trim();
    await writeFile(join(repo, "fixture.txt"), "uncommitted change\n");
    await command(process.execPath, [
      "--no-env-file",
      `--config=${join(root, "resources/bunfig.toml")}`,
      join(root, "scripts/configure.ts"),
      root,
      agent,
    ]);

    const models = Object.values(AgentRole).map((id) => ({
      id,
      reasoning: true,
      cost: costs,
    }));
    const efforts = {
      [AgentRole.Lead]: ReasoningLevel.High,
      [AgentRole.Worker]: ReasoningLevel.Medium,
      [AgentRole.Reviewer]: ReasoningLevel.Medium,
      [AgentRole.Explorer]: ReasoningLevel.Low,
    };
    await writeFile(
      join(agent, "models.json"),
      JSON.stringify({
        providers: {
          "openai-codex": {
            baseUrl: `http://127.0.0.1:${String(address.port)}/v1`,
            api: "openai-completions",
            apiKey: "fixture",
            models,
          },
        },
      }),
    );
    await writeFile(
      config,
      JSON.stringify({
        integrations: { worktrees: { enabled: true } },
        profile: Object.fromEntries(
          Object.values(AgentRole).map((model) => [
            model,
            {
              provider: DefaultProvider.ChatGPTSubscription,
              model,
              reasoning: efforts[model],
            },
          ]),
        ),
      }),
    );

    const pi = spawn(
      await piExecutable(),
      ["--mode", "rpc", "--offline", "--no-mcp", "--model", "openai-codex/lead"],
      {
        env,
        cwd: repo,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let spawnError: Error | undefined;
    pi.once("error", (error) => {
      spawnError = error;
    });
    const closed = new Promise<void>((resolve) => {
      pi.once("close", () => {
        resolve();
      });
    });
    let stderr = "";
    pi.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-8000);
    });
    const lines = createInterface({ input: pi.stdout });
    const events = lines[Symbol.asyncIterator]();
    const recent: unknown[] = [];
    const send = (id: string, type: RpcCommand, message?: string) => {
      pi.stdin.write(`${JSON.stringify({ id, type, message })}\n`);
    };
    const wait = async (predicate: (event: z.infer<typeof eventSchema>) => boolean) => {
      for (;;) {
        const line = await events.next();
        if (line.done === true) {
          throw new Error("Pi closed its RPC stream", { cause: spawnError });
        }

        const event = eventSchema.parse(JSON.parse(line.value));
        recent.push(event);
        if (recent.length > 12) {
          recent.shift();
        }

        if (predicate(event)) {
          return event;
        }
      }
    };
    const rpc = async (id: string, type: RpcCommand, message?: string) => {
      send(id, type, message);
      const response = await bounded(
        wait((event) => event.id === id),
        `Pi did not acknowledge ${id}`,
      );
      assert.equal(response.success, true, JSON.stringify(response));
    };
    try {
      await rpc("profile", RpcCommand.Prompt, "/studio-profile");
      await rpc(
        "lead",
        RpcCommand.Prompt,
        scenario === Scenario.Research
          ? "/morris --markdown Research committed fixture evidence"
          : "Delegate repository inspection. Author-only explanation: yellow lighthouse.",
      );
      if (scenario === Scenario.Cancel) {
        await bounded(provider.childStarted, "The Explorer did not reach the fixture provider");
        await rpc("cancel", RpcCommand.Abort);
      } else {
        await bounded(
          wait((event) => event.type === settledEvent),
          "The lead did not settle",
        );
      }

      assert.equal(provider.failure, undefined);
      const attemptsDir = join(state, "studio", "attempts");
      const [filename, extra] = (await readdir(attemptsDir)).filter((file) =>
        file.endsWith(".json"),
      );
      assert.ok(filename !== undefined && extra === undefined);
      const attempt = attemptSchema.parse(
        JSON.parse(await readFile(join(attemptsDir, filename), "utf8")),
      );
      const expected = allocationFailed
        ? "uncertain"
        : scenario === Scenario.Cancel
          ? "cancelled"
          : "complete";
      assert.equal(attempt.state, expected);
      assert.equal(attempt.source, source);
      assert.equal(attempt.role, role);
      assert.equal(attempt.reasoning, efforts[role]);
      if (scenario === Scenario.Research) {
        assert.equal(attempt.purpose, "research");
        assert.ok(attempt.discovery !== undefined);
      } else {
        assert.equal(attempt.purpose, undefined);
      }

      const [lead] = provider.requests;
      assert.ok(lead !== undefined);
      assert.ok(toolNames(lead).includes("spawn_agent"));
      const instructions = lead.messages
        .flatMap((message) =>
          (message.role === "system" || message.role === "developer") &&
          typeof message.content === "string"
            ? [message.content]
            : [],
        )
        .join("\n");
      assert.match(instructions, /Use spawn_agent/u);
      assert.match(instructions, /Prefer a short name.*retry_analyst/u);
      if (scenario === Scenario.Research) {
        assert.match(instructions, /call `spawn_agent` with `role: "explorer"`/u);
        assert.match(
          instructions,
          /call `spawn_agent` with `\{role:"explorer",purpose:"research"/u,
        );
      }

      assert.match(instructions, /Do not launch.*Codex.*Claude/iu);
      assert.ok(
        !toolNames(lead).some((name) => ["Agent", "SubagentWorkflow", "subagent"].includes(name)),
      );
      if (allocationFailed) {
        assert.ok(recent.some((event) => eventSchema.parse(event).message?.isError === true));
        recent.length = 0;
        await rpc("retry", RpcCommand.Prompt, "Retry the delegation.");
        await bounded(
          wait((event) => event.type === settledEvent),
          "The lead did not settle after retry",
        );
        const retained = attemptSchema.parse(
          JSON.parse(await readFile(join(attemptsDir, filename), "utf8")),
        );
        const files = (await readdir(attemptsDir)).filter((file) => file.endsWith(".json"));
        const outcomes = JSON.stringify(provider.requests);
        if (scenario === Scenario.AbsentAllocation) {
          assert.equal(retained.state, "failed");
          const replacement = files.find((file) => file !== filename);
          assert.ok(replacement !== undefined);
          const dispatched = attemptSchema.parse(
            JSON.parse(await readFile(join(attemptsDir, replacement), "utf8")),
          );
          assert.equal(dispatched.state, "complete");
        } else {
          assert.deepEqual(files, [filename]);
          assert.ok(recent.some((event) => eventSchema.parse(event).message?.isError === true));
          assert.ok(provider.requests.every((request) => request.model === AgentRole.Lead));
          if (scenario === Scenario.LostAllocation) {
            assert.equal(retained.worktree?.owner_id, attempt.id);
            assert.equal((await readdir(join(repo, ".worktrees"))).length, 1);
            assert.match(outcomes, /retained worktree/u);
          } else {
            assert.equal(retained.worktree, undefined);
            assert.match(
              outcomes,
              scenario === Scenario.UnconfirmedExit
                ? /original allocation process has not been confirmed stopped/u
                : /fixture owner lookup unavailable/u,
            );
          }
        }

        if (scenario === Scenario.StatusError) {
          assert.ok(fixtureManager !== undefined);
          const savedConfig = z.looseObject({}).parse(JSON.parse(await readFile(config, "utf8")));
          await writeFile(
            config,
            JSON.stringify({
              ...savedConfig,
              integrations: { worktrees: { enabled: true, executable: fixtureManager } },
            }),
          );
          recent.length = 0;
          await rpc(
            "changed-manager",
            RpcCommand.Prompt,
            "Retry after changing the worktree manager.",
          );
          await bounded(
            wait((event) => event.type === settledEvent),
            "The lead did not settle after changing the manager",
          );
          assert.ok(recent.some((event) => eventSchema.parse(event).message?.isError === true));
          assert.match(
            JSON.stringify(provider.requests),
            /Worktree Manager or its state directory changed/u,
          );
          assert.deepEqual(
            (await readdir(attemptsDir)).filter((file) => file.endsWith(".json")),
            [filename],
          );
        }

        console.log(`Native Pi delegation recovery verified for ${scenario}.`);
      } else {
        assert.ok(attempt.worktree);
        const checkout = attempt.worktree.path;
        assert.equal(dirname(checkout), join(repo, ".worktrees"));
        assert.equal(attempt.worktree.owner_id, attempt.id);
        assert.equal(
          await readFile(join(checkout, "fixture.txt"), "utf8"),
          "committed fixture evidence\n",
        );
        assert.ok(attempt.session !== undefined && attempt.sessionFile !== undefined);
        if (scenario === Scenario.Cancel) {
          console.log("Native Pi abort settled the child and retained its session locator.");
        } else {
          const transcript = await readFile(attempt.sessionFile, "utf8");
          const children = provider.requests.filter((request) => request.model === role);
          const [child] = children;
          assert.ok(child !== undefined);
          assert.equal(children.length, 2);
          const hasReviewInstructions = child.messages.some(
            (message) =>
              (message.role === "system" || message.role === "developer") &&
              typeof message.content === "string" &&
              message.content.includes(coldReadInstructions),
          );
          assert.equal(hasReviewInstructions, role === AgentRole.Reviewer);
          if (scenario === Scenario.Research) {
            assert.match(JSON.stringify(child.messages), /Morris independent research/u);
            assert.match(JSON.stringify(child.messages), /Committed source revision/u);
            assert.match(
              JSON.stringify(child.messages),
              /Counterevidence or unresolved uncertainty/u,
            );
          }

          assert.doesNotMatch(JSON.stringify(child.messages), /yellow lighthouse/);
          assert.deepEqual(new Set(toolNames(child)), new Set(["read", "ls", "find", "grep"]));
          const readContents = transcript
            .trim()
            .split("\n")
            .flatMap((line) => {
              const parsed = childReadReceiptSchema.safeParse(JSON.parse(line));
              return parsed.success ? parsed.data.message.content.map((part) => part.text) : [];
            });
          assert.deepEqual(readContents, ["committed fixture evidence\n"]);
          console.log("Native Pi delegation, exact worktree and snapshot tools verified.");
        }
      }
    } catch (error) {
      console.error(JSON.stringify(recent, null, 2), stderr);
      throw error;
    } finally {
      lines.close();
      pi.kill("SIGTERM");
      const kill = setTimeout(() => {
        pi.kill("SIGKILL");
      }, 5000);
      try {
        await closed;
      } finally {
        clearTimeout(kill);
      }
    }
  } finally {
    await new Promise<void>((resolve) => {
      provider.server.close(() => {
        resolve();
      });
      provider.server.closeAllConnections();
    });
  }
}

const [argument, extra] = process.argv.slice(2);
assert.equal(extra, undefined, "Choose at most one scenario");
const scenario = z.enum(Scenario).parse(argument ?? Scenario.Complete);
const roles: DelegatedRole[] = [AgentRole.Explorer];
if (scenario === Scenario.Complete) {
  roles.push(AgentRole.Reviewer);
}

for (const role of roles) {
  const fixture = await mkdtemp(join(tmpdir(), "studio-delegation-"));
  try {
    await exercise(scenario, await realpath(fixture), role);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}
if (scenario === Scenario.Complete) {
  const fixture = await mkdtemp(join(tmpdir(), "studio-socrates-research-"));
  try {
    await exercise(Scenario.Research, await realpath(fixture), AgentRole.Explorer);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}
