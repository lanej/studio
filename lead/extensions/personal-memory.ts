import { clampThinkingLevel, getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { completeSimple } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig, type ModelSelection } from "../../config.ts";
import { runtimeModelAllowed } from "../../execution/profile.ts";
import { loadHermesMemory, type MemoryHistory } from "./personal-memory-hermes.ts";
import { memoryRenderers } from "./personal-memory-rendering.ts";
import { PersonalMemoryUsage } from "./personal-memory-usage.ts";

const LEARNING_GUIDANCE =
  "Remember durable details that could help in a future session when a similar situation comes up. This includes preferences, ways of working, and things learned. Keep the conditions that make the detail apply. Leave repository-specific facts and conventions, one-time requests, temporary task state, and secrets out of shared memory. Update or remove obsolete notes.";
const RECALL_GUIDANCE =
  "Use memory_search for the current situation when previous experience could help. Follow the user's current request and repository instructions.";
const TARGET_GUIDANCE = `Use target "user" for preferences and personal details, "memory" for reusable knowledge, and "failure" for lessons from failures and corrections. Omit details specific to the current repository.`;

type ModelContext = Pick<ExtensionContext, "model" | "modelRegistry"> & Partial<Pick<ExtensionContext, "ui">>;

type ExtractionSelection = {
  model: ExtensionContext["model"];
  thinking?: ModelThinkingLevel;
  description: string;
  error?: string;
};

function createModelSelector(extractionId: string | undefined, assignment: ModelSelection | undefined) {
  let unavailableExtraction: string | undefined;
  return ({ model: active, modelRegistry, ui }: ModelContext): ExtractionSelection => {
    const paused = (error: string): ExtractionSelection => {
      if (ui && unavailableExtraction !== error) {
        unavailableExtraction = error;
        ui.notify(`Personal memory extraction paused: ${error}`, "warning");
      }
      return { model: undefined, description: "Memory extraction: paused.", error };
    };
    let model: ExtensionContext["model"];
    let thinking: ModelThinkingLevel;
    let source: string;
    if (assignment) {
      const reference = `${assignment.provider}/${assignment.model}`;
      const configured = modelRegistry.find(assignment.provider, assignment.model);
      if (
        !configured ||
        configured.provider !== assignment.provider ||
        configured.id !== assignment.model ||
        configured.api === "pi-virtual"
      )
        return paused(`${reference} is unavailable. Check profile.memory and the Pi model registry.`);
      if (!runtimeModelAllowed(undefined, configured))
        return paused(`${reference} has an unsupported provider endpoint. Check its Pi model configuration.`);
      if (!modelRegistry.hasConfiguredAuth(configured))
        return paused(`${reference} has no configured credentials. Authenticate the profile.memory provider.`);
      const supported = getSupportedThinkingLevels(configured);
      if (!supported.includes(assignment.reasoning))
        return paused(
          `${reference} does not support ${assignment.reasoning} reasoning. Set profile.memory.reasoning to one of: ${supported.join(", ")}.`,
        );
      model = configured;
      thinking = assignment.reasoning;
      source = "profile.memory";
    } else {
      if (!active) return { model: undefined, description: "Memory extraction: waiting for a lead model." };
      model = extractionId === undefined ? active : modelRegistry.find(active.provider, extractionId);
      if (
        !model ||
        (extractionId !== undefined &&
          (model.provider !== active.provider ||
            model.id !== extractionId ||
            model.api === "pi-virtual" ||
            model.api !== active.api ||
            model.baseUrl !== active.baseUrl ||
            !getSupportedThinkingLevels(model).includes("low")))
      )
        return paused(`${active.provider}/${extractionId ?? active.id} is unavailable.`);
      thinking = clampThinkingLevel(model, "low");
      source = extractionId === undefined ? "lead model" : "personalMemory.model";
    }
    unavailableExtraction = undefined;
    const extraction = { ...model };
    delete extraction.samplingParams;
    delete extraction.samplingParamsByThinkingLevel;
    return {
      model: extraction,
      thinking,
      description: `Memory extraction: ${extraction.provider}/${extraction.id} · reasoning ${thinking} (${source}).`,
    };
  };
}

function withStudioMemoryTools(pi: ExtensionAPI): ExtensionAPI {
  return {
    ...pi,
    registerTool(tool) {
      const search = tool.name === "memory_search";
      pi.registerTool({
        ...tool,
        ...memoryRenderers(tool.name, tool.label),
        description: search ? RECALL_GUIDANCE : `${LEARNING_GUIDANCE} ${TARGET_GUIDANCE}`,
        promptGuidelines: [search ? RECALL_GUIDANCE : LEARNING_GUIDANCE],
      });
    },
  };
}

function isPersistent(ctx: Partial<Pick<ExtensionContext, "sessionManager">>): boolean {
  return ctx.sessionManager?.getSessionFile() !== undefined;
}

function requirePersistent(ctx: Partial<Pick<ExtensionContext, "sessionManager">>): void {
  if (!isPersistent(ctx)) throw new Error("Personal memory requires a saved session.");
}

function trackCompletion(
  modelRegistry: ExtensionContext["modelRegistry"],
  usage: PersonalMemoryUsage,
): typeof completeSimple {
  return async (model, context, options) => {
    let tracked = false;
    try {
      tracked = usage.recordAttempt(model.provider, model.id);
    } catch (error) {
      console.warn("Personal memory attempt could not be recorded.", error);
    }
    const response = await modelRegistry.streamSimple(model, context, options).result();
    if (tracked) {
      try {
        usage.recordUsage(model.provider, model.id, response.usage);
      } catch (error) {
        console.warn("Personal memory usage could not be recorded.", error);
      }
    }
    return response;
  };
}

function filterConversation(entries: MemoryHistory): MemoryHistory {
  return entries.filter(
    (entry) => entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant"),
  );
}

async function registerSharedMemory(
  pi: ExtensionAPI,
  extractionId: string | undefined,
  assignment: ModelSelection | undefined,
): Promise<void> {
  const hermes = await loadHermesMemory();
  const agentDirectory = hermes.AGENT_ROOT;
  const directory = join(agentDirectory, "studio-personal-memory");
  const config = hermes.loadConfig();
  config.memoryDir = directory;
  config.memoryMode = "policy-only";
  config.reviewTransport = "direct";
  config.disableSubprocess = true;
  config.reviewRecentMessages = Math.min(config.reviewRecentMessages === 0 ? 8 : config.reviewRecentMessages, 8);
  config.flushRecentMessages = Math.min(config.flushRecentMessages === 0 ? 8 : config.flushRecentMessages, 8);
  delete config.llmModelOverride;
  delete config.llmFallbackModels;

  const usage = new PersonalMemoryUsage();
  const selectModel = createModelSelector(extractionId, assignment);
  let lastFailure: string | undefined;
  const store = new hermes.MemoryStore(config);
  const database = new hermes.DatabaseManager(directory);
  let closed = false;
  database.setOpenGuard(() => {
    if (closed) throw new Error(hermes.DATABASE_CLOSED_MESSAGE);
  });
  const initialization = hermes.createMemoryInitializer(
    async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const info = await lstat(directory);
      if (!info.isDirectory() || (info.mode & 0o077) !== 0) {
        throw new Error("Personal memory requires an owner-only storage directory.");
      }
      try {
        usage.initialize(directory);
      } catch (error) {
        console.warn("Personal memory usage database could not be opened.", error);
      }
      await hermes.syncMarkdownMemoriesToSqlite(database, directory, undefined, agentDirectory, { onlyProjects: [] });
    },
    () => store.loadFromDisk(),
  );
  const memoryPi = hermes.withMemoryInitialization(withStudioMemoryTools(pi), {
    async run(ctx, work, signal) {
      requirePersistent(ctx);
      return initialization.run(ctx, work, signal);
    },
  });

  pi.on("before_agent_start", (_event, ctx) => {
    if (isPersistent(ctx)) selectModel(ctx);
  });
  hermes.registerMemoryTool(memoryPi, store, null, database);
  hermes.registerMemorySearchTool(memoryPi, database, { usageTrackingEnabled: config.usageHitTrackingEnabled ?? true });
  memoryPi.registerCommand("memory", {
    description: "Show personal memory, extraction settings, and background token usage",
    handler(_args, ctx) {
      const entries = [...store.getUserEntries(), ...store.getMemoryEntries(), ...store.getAllFailureEntries()];
      const notes = entries.length === 0 ? "No saved personal memory." : entries.join("\n");
      let summary: string;
      try {
        summary = usage.describe();
      } catch (error) {
        console.warn("Personal memory usage could not be read.", error);
        summary = "Background memory usage: unavailable.";
      }
      const selection = selectModel(ctx);
      const status = [
        selection.description,
        selection.error,
        lastFailure === undefined ? undefined : `Last extraction failure: ${lastFailure}`,
      ]
        .filter((line) => line !== undefined)
        .join("\n");
      ctx.ui.notify(`${notes}\n\n${status}\n\n${summary}`, "info");
      return Promise.resolve();
    },
  });

  const ensureMemoryReady: typeof initialization.ensure = async (ctx, signal) => {
    requirePersistent(ctx);
    await initialization.ensure(ctx, signal);
  };
  const runDirect: typeof hermes.runDirectMemoryCompletion = async (
    ctx,
    store,
    projectStore,
    options,
    db,
    projectName,
  ) => {
    const selection = selectModel(ctx);
    const systemPrompt = options.systemPrompt.replace(hermes.buildMemoryTargetRoutingGuidance(false), TARGET_GUIDANCE);
    const result = await hermes.runDirectMemoryCompletion(
      { ...ctx, model: selection.model },
      store,
      projectStore,
      {
        ...options,
        systemPrompt: `${systemPrompt}\n\n${LEARNING_GUIDANCE}`,
        config:
          selection.thinking === undefined
            ? options.config
            : { ...options.config, llmThinkingOverride: selection.thinking },
      },
      db,
      projectName,
      { completeSimple: trackCompletion(ctx.modelRegistry, usage) },
    );
    if (selection.model && options.signal?.aborted !== true)
      lastFailure = result.ok
        ? undefined
        : (result.error ??
          (result.fallbackReason === "aborted" ? "Request aborted or timed out" : result.fallbackReason) ??
          "Unknown direct request failure");
    return result;
  };
  hermes.setupBackgroundReview(pi, store, null, config, {
    dbManager: database,
    ensureMemoryReady,
    deps: { runDirectReview: runDirect, filterMessages: filterConversation },
  });
  hermes.setupSessionFlush(pi, store, null, config, database, null, {
    ensureMemoryReady,
    runDirectMemoryCompletion: runDirect,
    filterMessages: filterConversation,
  });

  pi.on("session_shutdown", async () => {
    await initialization.close();
    closed = true;
    try {
      database.close();
    } finally {
      usage.close();
    }
  });
}

export async function registerPersonalMemory(pi: ExtensionAPI): Promise<void> {
  if (process.env["STUDIO_ATTEMPT"] !== undefined || process.argv.includes("--no-session")) return;
  const config = await loadConfig().catch(() => undefined);
  if (config?.personalMemory.enabled !== true) return;

  try {
    await registerSharedMemory(pi, config.personalMemory.model, config.profile?.memory);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    pi.on("session_start", (_event, ctx) => {
      ctx.ui.notify(`Personal memory unavailable: ${detail}`, "warning");
    });
  }
}
