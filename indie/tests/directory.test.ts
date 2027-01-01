import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createReadToolDefinition,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type CreateAgentSessionRuntimeFactory,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { registerDirectory } from "../lead/extensions/directory.ts";
import studioExtension from "../extension.ts";
import { delegateTool } from "../delegation/contracts.ts";
import { AgentRole } from "../config.ts";
import { PiMode } from "../integrations/pi-contract.ts";

await test("/cd carries the active conversation and tree into rebuilt native Pi tools and project context", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "studio-cd-")));
  const oldAgentDir = process.env["PI_CODING_AGENT_DIR"];
  const oldAttempt = process.env["STUDIO_ATTEMPT"];
  const oldConfig = process.env["STUDIO_CONFIG"];
  t.after(async () => {
    if (oldAgentDir === undefined) {
      delete process.env["PI_CODING_AGENT_DIR"];
    } else {
      process.env["PI_CODING_AGENT_DIR"] = oldAgentDir;
    }

    if (oldAttempt === undefined) {
      delete process.env["STUDIO_ATTEMPT"];
    } else {
      process.env["STUDIO_ATTEMPT"] = oldAttempt;
    }

    if (oldConfig === undefined) {
      delete process.env["STUDIO_CONFIG"];
    } else {
      process.env["STUDIO_CONFIG"] = oldConfig;
    }

    await rm(root, { recursive: true, force: true });
  });
  const source = join(root, "source");
  const target = join(root, "other project");
  const agentDir = join(root, "agent");
  for (const directory of [source, target, agentDir]) {
    await mkdir(directory, { recursive: true });
  }
  process.env["PI_CODING_AGENT_DIR"] = agentDir;
  const configFile = join(root, "config.json");
  process.env["STUDIO_CONFIG"] = configFile;
  const managerExecutable = join(root, "worktree-fixture");
  await writeFile(managerExecutable, "#!/bin/sh\nexit 97\n", { mode: 0o755 });
  const config = {
    integrations: {
      worktrees: { enabled: true, executable: managerExecutable },
    },
    idleCompaction: { enabled: false },
    profile: Object.fromEntries(
      Object.values(AgentRole).map((role) => [
        role,
        { provider: "fixture", model: "tiny", reasoning: "low" },
      ]),
    ),
  };
  await writeFile(configFile, JSON.stringify(config));
  delete process.env["STUDIO_ATTEMPT"];
  await writeFile(join(source, "AGENTS.md"), "SOURCE_PROJECT_INSTRUCTIONS");
  await writeFile(join(target, "AGENTS.md"), "TARGET_PROJECT_INSTRUCTIONS");
  await writeFile(join(target, "marker.txt"), "destination contents");
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        fixture: {
          baseUrl: "https://bedrock-mantle.us-east-1.api.aws/v1",
          api: "openai-completions",
          apiKey: "fixture",
          models: [
            { id: "tiny", reasoning: true },
            { id: "other", reasoning: true },
          ],
        },
      },
    }),
  );
  const notifications: string[] = [];
  let children = false;
  let cancel = false;
  let cancelledSwitches = 0;
  let fullStudio = false;
  let readDirectory: ReturnType<typeof registerDirectory> = (_id, cwd) => cwd;
  let standaloneTool: string | undefined;
  const factory: CreateAgentSessionRuntimeFactory = async (options) => {
    const services = await createAgentSessionServices({
      cwd: options.cwd,
      agentDir,
      settingsManager: SettingsManager.inMemory(
        {
          defaultProvider: "fixture",
          defaultModel: "tiny",
          defaultThinkingLevel: "low",
        },
        { projectTrusted: true },
      ),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        extensionFactories: [
          async (pi) => {
            if (fullStudio) {
              await studioExtension(pi);
            } else {
              readDirectory = registerDirectory(pi, () => children);
            }

            if (standaloneTool !== undefined) {
              pi.registerTool({
                ...createReadToolDefinition(options.cwd),
                name: standaloneTool,
              });
            }

            pi.on("session_before_switch", () => {
              if (cancel) {
                cancelledSwitches++;
              }

              return { cancel };
            });
          },
        ],
      },
    });
    const result = await createAgentSessionFromServices({
      services,
      sessionManager: options.sessionManager,
      ...(!options.sessionStartEvent ? {} : { sessionStartEvent: options.sessionStartEvent }),
    });
    return { ...result, services, diagnostics: services.diagnostics };
  };
  const manager = SessionManager.create(source);
  const firstMessage = manager.appendMessage({
    role: "user",
    content: "Remember our deployment target is cobalt.",
    timestamp: Date.now(),
  });
  manager.appendCompaction("The deployment target is cobalt.", firstMessage, 100);
  manager.appendSessionInfo("Moving conversation");
  const originalFile = manager.getSessionFile();
  assert.ok(originalFile !== undefined);
  const runtime = await createAgentSessionRuntime(factory, {
    cwd: source,
    agentDir,
    sessionManager: manager,
  });
  const bind = async (session: AgentSession): Promise<void> => {
    await session.bindExtensions({
      mode: PiMode.Tui,
      uiContext: {
        ...session.extensionRunner.getUIContext(),
        notify: (message) => notifications.push(message),
      },
      commandContextActions: {
        waitForIdle: () => session.waitForIdle(),
        newSession: (options) => runtime.newSession(options),
        fork: (entry, options) => runtime.fork(entry, options),
        navigateTree: (entry, options) => session.navigateTree(entry, options),
        switchSession: (path, options) => runtime.switchSession(path, options),
        reload: () => Promise.reject(new Error("Unexpected reload")),
      },
    });
  };
  runtime.setRebindSession(bind);
  await bind(runtime.session);
  const selected = manager.getLeafId();
  assert.ok(selected !== null);
  const inactive = manager.appendMessage({
    role: "user",
    content: "This abandoned branch must not become the active conversation.",
    timestamp: Date.now(),
  });
  const recordImageRead = (sessionManager: SessionManager, toolCallId: string) =>
    sessionManager.appendMessage({
      role: "toolResult",
      toolCallId,
      toolName: "read",
      content: [{ type: "text", text: "![Chart](./chart.png)" }],
      isError: false,
      timestamp: Date.now(),
    });
  const abandonedRead = recordImageRead(manager, "source-image");
  manager.branch(selected);
  runtime.session.refreshContext();
  const conversation = manager.buildSessionProjection().messages;
  const branch = manager.getBranch();
  const original = await readFile(originalFile, "utf8");
  const cd = async (
    path: string,
    overrides: Partial<ExtensionCommandContext> = {},
  ): Promise<void> => {
    const runner = runtime.session.extensionRunner;
    const command = runner.getCommand("cd");
    assert.ok(command !== undefined);
    await command.handler(path, {
      ...runner.createCommandContext(),
      ...overrides,
    });
  };
  try {
    const model = runtime.session.model;
    assert.equal(model?.id, "tiny");
    const thinking = runtime.session.thinkingLevel;
    assert.match(runtime.session.systemPrompt, /SOURCE_PROJECT_INSTRUCTIONS/u);
    await cd(target, { sessionManager: SessionManager.inMemory(source) });
    assert.match(notifications.at(-1) ?? "", /unavailable with --no-session/u);
    await cd("missing");
    assert.equal(runtime.cwd, source);
    await cd(join(target, "marker.txt"));
    assert.match(notifications.at(-1) ?? "", /Not a directory/u);
    await cd(target, { hasPendingMessages: () => true });
    assert.match(notifications.at(-1) ?? "", /queued messages/u);
    children = true;
    await cd(target);
    assert.match(notifications.at(-1) ?? "", /delegated work/u);
    children = false;
    process.env["STUDIO_ATTEMPT"] = "managed-task";
    await cd(target);
    assert.match(notifications.at(-1) ?? "", /assigned checkout/u);
    delete process.env["STUDIO_ATTEMPT"];
    assert.equal(runtime.cwd, source);
    cancel = true;
    await cd(target);
    assert.equal(runtime.cwd, source);
    assert.equal(cancelledSwitches, 1, notifications.at(-1));
    const targetManager = SessionManager.create(target);
    assert.deepEqual(await readdir(targetManager.getSessionDir()), []);
    cancel = false;
    await cd('"../other project"');
    assert.equal(runtime.cwd, target);
    assert.equal(runtime.session.sessionManager.getCwd(), target);
    const continued = runtime.session.sessionManager;
    assert.deepEqual(
      continued.buildSessionProjection().messages.slice(0, conversation.length),
      conversation,
    );
    assert.equal(
      JSON.stringify(continued.getBranch().slice(0, branch.length)),
      JSON.stringify(branch),
    );
    assert.ok(continued.getEntry(inactive) !== undefined);
    assert.equal(
      continued.getBranch().some((entry) => entry.id === inactive),
      false,
    );
    assert.equal(readDirectory("source-image", target), source);
    const continuationFile = continued.getSessionFile();
    assert.ok(continuationFile !== undefined);
    // A native fork at the abandoned read drops the subsequent /cd marker.
    const fork = SessionManager.open(continuationFile).createBranchedSession(abandonedRead);
    assert.ok(fork !== undefined);
    await runtime.switchSession(fork);
    assert.equal(runtime.cwd, target);
    assert.equal(readDirectory("source-image", target), source);
    await runtime.switchSession(continuationFile);
    assert.equal(continued.getSessionName(), "Moving conversation");
    const modelContext = JSON.stringify(runtime.session.agent.state.messages);
    assert.match(modelContext, /deployment target is cobalt/u);
    assert.match(modelContext, /Working directory changed/u);
    assert.doesNotMatch(modelContext, /abandoned branch/u);
    assert.match(runtime.session.systemPrompt, /TARGET_PROJECT_INSTRUCTIONS/u);
    assert.doesNotMatch(runtime.session.systemPrompt, /SOURCE_PROJECT_INSTRUCTIONS/u);
    const switchedModel = runtime.session.model;
    assert.ok(switchedModel !== undefined);
    assert.equal(switchedModel.id, model.id);
    assert.equal(switchedModel.provider, model.provider);
    assert.equal(runtime.session.thinkingLevel, thinking);
    assert.equal(runtime.session.sessionManager.getHeader()?.parentSession, originalFile);
    assert.equal(await readFile(originalFile, "utf8"), original);
    const output = await runtime.session.executeBash("pwd; cat marker.txt");
    assert.match(output.output, /other project\ndestination contents/u);
    const read = runtime.session.agent.state.tools.find((tool) => tool.name === "read");
    assert.ok(read !== undefined);
    const result = await read.execute("native-read", { path: "marker.txt" });
    assert.match(JSON.stringify(result), /destination contents/u);
    const sessionId = runtime.session.sessionId;
    await cd(".");
    assert.equal(runtime.session.sessionId, sessionId);
    recordImageRead(runtime.session.sessionManager, "target-image");
    assert.equal(readDirectory("target-image", target), target);
    await cd(source);
    assert.equal(runtime.cwd, source);
    assert.equal(readDirectory("source-image", source), source);
    assert.equal(readDirectory("target-image", source), target);
    assert.match(runtime.session.systemPrompt, /SOURCE_PROJECT_INSTRUCTIONS/u);
    assert.deepEqual(
      runtime.session.sessionManager
        .buildSessionProjection()
        .messages.slice(0, conversation.length),
      conversation,
    );
    fullStudio = true;
    await runtime.switchSession(originalFile);
    const driver = runtime.session.extensionRunner;
    const applyProfile = async (session: AgentSession) => {
      const runner = session.extensionRunner;
      const command = runner.getCommand("studio-profile");
      assert.ok(command !== undefined);
      await command.handler("", runner.createCommandContext());
    };
    assert.ok(runtime.session.getActiveToolNames().includes(delegateTool));
    assert.ok(runtime.session.getActiveToolNames().includes("list_agents"));
    const other = driver.createCommandContext().modelRegistry.find("fixture", "other");
    assert.ok(other !== undefined);
    await runtime.session.setModel(other);
    assert.ok(!runtime.session.getActiveToolNames().includes(delegateTool));
    assert.ok(!runtime.session.getActiveToolNames().includes("list_agents"));
    await applyProfile(runtime.session);
    assert.ok(runtime.session.getActiveToolNames().includes(delegateTool));
    assert.ok(runtime.session.getActiveToolNames().includes("list_agents"));
    for (const tool of [undefined, "Agent", "subagent", "SubagentWorkflow", "list_agents"]) {
      standaloneTool = tool;
      const sessionManager =
        tool === undefined
          ? SessionManager.inMemory(source)
          : SessionManager.create(source, join(root, "conflicting-sessions"));
      const { session } = await factory({
        cwd: source,
        agentDir,
        sessionManager,
      });
      try {
        await session.bindExtensions({ mode: PiMode.Rpc });
        await session.setModel(other);
        await applyProfile(session);
        assert.equal(session.model?.id, "tiny");
        assert.ok(!session.getActiveToolNames().includes(delegateTool), tool ?? "--no-session");
      } finally {
        session.dispose();
      }
    }
    standaloneTool = undefined;
    runtime.session.setThinkingLevel("high");
    await cd(target);
    assert.ok(runtime.session.getActiveToolNames().includes(delegateTool));
    assert.ok(runtime.session.getActiveToolNames().includes("list_agents"));
    assert.equal(runtime.session.thinkingLevel, "high");
    await writeFile(configFile, JSON.stringify({ ...config, delegation: { enabled: false } }));
    await cd(source);
    assert.ok(!runtime.session.getActiveToolNames().includes(delegateTool));
    assert.ok(!runtime.session.getActiveToolNames().includes("list_agents"));
    await writeFile(configFile, JSON.stringify({ ...config, integrations: {} }));
    await cd(target);
    assert.ok(!runtime.session.getActiveToolNames().includes(delegateTool));
    assert.ok(!runtime.session.getActiveToolNames().includes("list_agents"));
    await writeFile(configFile, JSON.stringify({ ...config, profile: undefined }));
    await cd(source);
    assert.equal(runtime.session.getActiveToolNames().includes(delegateTool), false);
    await applyProfile(runtime.session);
    assert.ok(
      notifications.some((message) => message.includes("Configure the global Studio profile")),
    );
  } finally {
    await runtime.dispose();
  }
});
