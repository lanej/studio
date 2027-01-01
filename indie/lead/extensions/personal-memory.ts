import {
  clampThinkingLevel,
  getSupportedThinkingLevels,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import type { completeSimple } from "@earendil-works/pi-ai/compat";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
  type UsageRecord,
} from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type ModelSelection, type StudioConfig, personalMemoryEligible } from "../../config.ts";
import { resolveLaunchModel } from "../../execution/profile.ts";
import { loadPersonalMemoryConfig } from "../../sessions/validate-launch.ts";
import { loadHermesMemory, type MemoryHistory } from "./personal-memory-hermes.ts";
import { memoryRenderers, reviewLines, reviewNotice } from "./personal-memory-rendering.ts";
import { hasReportedUsage, PersonalMemoryUsage } from "./personal-memory-usage.ts";

const LEARNING_GUIDANCE =
  "Remember durable details that could help in a future session when a similar situation comes up. This includes preferences, ways of working, and things learned. Keep the conditions that make the detail apply. Leave repository-specific facts and conventions, one-time requests, temporary task state, and secrets out of shared memory. Update or remove obsolete notes.";
const RECALL_GUIDANCE =
  "Use memory_search for the current situation when previous experience could help. Follow the user's current request and repository instructions.";
const TARGET_GUIDANCE = `Use target "user" for preferences and personal details, "memory" for reusable knowledge, and "failure" for lessons from failures and corrections. Omit details specific to the current repository.`;

type ModelContext = Pick<ExtensionContext, "model" | "modelRegistry"> &
  Partial<Pick<ExtensionContext, "ui">>;

type AppendUsage = (record: UsageRecord) => void;

type ActiveUsageWriter = { session: ExtensionContext["sessionManager"]; append: AppendUsage };

const activeUsageWritersKey = Symbol.for("studio.personalMemory.activeUsageWriters");
const host = globalThis as typeof globalThis & {
  [activeUsageWritersKey]?: Map<string, ActiveUsageWriter>;
};
// Pi loads a fresh extension instance on resume, including when the originating session is reopened.
const activeUsageWriters = host[activeUsageWritersKey] ?? new Map<string, ActiveUsageWriter>();
host[activeUsageWritersKey] = activeUsageWriters;

function sessionUsageKey(file: string, id: string): string {
  return JSON.stringify([file, id]);
}

function captureSessionUsage(session: ExtensionContext["sessionManager"]): AppendUsage | undefined {
  const file = session.getSessionFile();
  if (file === undefined) {
    return undefined;
  }

  const id = session.getSessionId();
  const key = sessionUsageKey(file, id);

  return (record) => {
    const live = activeUsageWriters.get(key);
    if (SessionManager.appendUsageToPendingSession?.(file, id, record, live?.session) === true) {
      return;
    }

    if (live !== undefined) {
      live.append(record);
      return;
    }

    // The provider may finish after Pi has disposed the extension that made the request.
    if (!existsSync(file)) {
      return;
    }

    const origin = SessionManager.open(file);
    if (origin.getSessionId() === id) {
      origin.appendUsage(record.kind, record.provider, record.model, record.usage);
    }
  };
}

type ExtractionSelection = {
  model: ExtensionContext["model"];
  thinking?: ModelThinkingLevel;
  description: string;
  error?: string;
};

function createModelSelector(
  extractionId: string | undefined,
  assignment: ModelSelection | undefined,
) {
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
      const resolved = resolveLaunchModel(modelRegistry, "memory", assignment);
      if (resolved.setting !== undefined) {
        return paused(resolved.message);
      }

      if (!modelRegistry.hasConfiguredAuth(resolved.model)) {
        return paused(
          `${reference} has no configured credentials. Authenticate the profile.memory provider.`,
        );
      }

      model = resolved.model;
      thinking = assignment.reasoning;
      source = "profile.memory";
    } else {
      if (!active) {
        return { model: undefined, description: "Memory extraction: waiting for a lead model." };
      }

      model =
        extractionId === undefined ? active : modelRegistry.find(active.provider, extractionId);
      if (
        !model ||
        (extractionId !== undefined &&
          (model.provider !== active.provider ||
            model.id !== extractionId ||
            model.api === "pi-virtual" ||
            model.api !== active.api ||
            model.baseUrl !== active.baseUrl ||
            !getSupportedThinkingLevels(model).includes("low")))
      ) {
        return paused(`${active.provider}/${extractionId ?? active.id} is unavailable.`);
      }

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
  if (!isPersistent(ctx)) {
    throw new Error("Personal memory requires a saved session.");
  }
}

function trackCompletion(
  modelRegistry: ExtensionContext["modelRegistry"],
  usage: PersonalMemoryUsage,
  appendSessionUsage: AppendUsage | undefined,
): typeof completeSimple {
  return async (model, context, options) => {
    let tracked = false;
    try {
      tracked = usage.recordAttempt(model.provider, model.id);
    } catch (error) {
      console.warn("Personal memory attempt could not be recorded.", error);
    }
    const response = await modelRegistry.streamSimple(model, context, options).result();
    if (appendSessionUsage !== undefined && hasReportedUsage(response.usage)) {
      try {
        appendSessionUsage({
          kind: "memory_extraction",
          provider: response.provider,
          model: response.responseModel ?? response.model,
          usage: response.usage,
        });
      } catch (error) {
        console.warn("Personal memory usage could not be added to the originating session.", error);
      }
    }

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
    (entry) =>
      entry.type === "message" &&
      (entry.message.role === "user" || entry.message.role === "assistant"),
  );
}

async function registerSharedMemory(
  pi: ExtensionAPI,
  extractionId: string | undefined,
  assignment: ModelSelection | undefined,
  display: StudioConfig["display"],
): Promise<void> {
  const hermes = await loadHermesMemory();
  const agentDirectory = hermes.AGENT_ROOT;
  const directory = join(agentDirectory, "studio-personal-memory");
  const config = hermes.loadConfig();
  config.memoryDir = directory;
  config.memoryMode = "policy-only";
  config.reviewTransport = "direct";
  config.disableSubprocess = true;
  config.reviewRecentMessages = Math.min(
    config.reviewRecentMessages === 0 ? 8 : config.reviewRecentMessages,
    8,
  );
  config.flushRecentMessages = Math.min(
    config.flushRecentMessages === 0 ? 8 : config.flushRecentMessages,
    8,
  );
  delete config.llmModelOverride;
  delete config.llmFallbackModels;

  const usage = new PersonalMemoryUsage();
  const appendUsage: AppendUsage = (record) => {
    pi.appendUsage(record);
  };
  let activeUsageKey: string | undefined;
  pi.on("session_start", (_event, { sessionManager }) => {
    const file = sessionManager.getSessionFile();
    if (file === undefined) {
      return;
    }

    activeUsageKey = sessionUsageKey(file, sessionManager.getSessionId());
    activeUsageWriters.set(activeUsageKey, { session: sessionManager, append: appendUsage });
  });
  const selectModel = createModelSelector(extractionId, assignment);
  let lastFailure: string | undefined;
  let lastReview: ReturnType<typeof reviewLines> = [];
  const store = new hermes.MemoryStore(config);
  const database = new hermes.DatabaseManager(directory);
  let closed = false;
  database.setOpenGuard(() => {
    if (closed) {
      throw new Error(hermes.DATABASE_CLOSED_MESSAGE);
    }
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
      await hermes.syncMarkdownMemoriesToSqlite(database, directory, undefined, agentDirectory, {
        onlyProjects: [],
      });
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
    if (isPersistent(ctx)) {
      selectModel(ctx);
    }
  });
  hermes.registerMemoryTool(memoryPi, store, null, database);
  hermes.registerMemorySearchTool(memoryPi, database, {
    usageTrackingEnabled: config.usageHitTrackingEnabled ?? true,
  });
  memoryPi.registerCommand("memory", {
    description:
      "Show personal memory and usage, or /memory changes for the latest automatic edits",
    handler(args, ctx) {
      if (args.trim() === "changes") {
        ctx.ui.notify(
          reviewNotice(lastReview, ctx.mode === "tui" ? ctx.ui.theme : undefined, true),
          "info",
        );
        return Promise.resolve();
      }

      const entries = [
        ...store.getUserEntries(),
        ...store.getMemoryEntries(),
        ...store.getAllFailureEntries(),
      ];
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
    const appendSessionUsage = captureSessionUsage(ctx.sessionManager);
    const systemPrompt = options.systemPrompt.replace(
      hermes.buildMemoryTargetRoutingGuidance(false),
      TARGET_GUIDANCE,
    );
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
      { completeSimple: trackCompletion(ctx.modelRegistry, usage, appendSessionUsage) },
    );
    if (selection.model && options.signal?.aborted !== true) {
      lastFailure = result.ok
        ? undefined
        : (result.error ??
          (result.fallbackReason === "aborted"
            ? "Request aborted or timed out"
            : result.fallbackReason) ??
          "Unknown direct request failure");
    }

    return result;
  };
  hermes.setupBackgroundReview(pi, store, null, config, {
    dbManager: database,
    ensureMemoryReady,
    deps: {
      runDirectReview: runDirect,
      filterMessages: filterConversation,
      notifyChanges(ctx, changes) {
        const lines = reviewLines(changes);
        if (lines.length === 0) {
          return;
        }

        lastReview = lines;
        ctx.ui.notify(
          reviewNotice(lines, ctx.mode === "tui" ? ctx.ui.theme : undefined, false, display),
          "info",
        );
      },
    },
  });
  hermes.setupSessionFlush(pi, store, null, config, database, null, {
    ensureMemoryReady,
    runDirectMemoryCompletion: runDirect,
    filterMessages: filterConversation,
  });

  pi.on("session_shutdown", async () => {
    try {
      await initialization.close();
      closed = true;
      database.close();
    } finally {
      if (
        activeUsageKey !== undefined &&
        activeUsageWriters.get(activeUsageKey)?.append === appendUsage
      ) {
        activeUsageWriters.delete(activeUsageKey);
      }

      usage.close();
    }
  });
}

export async function registerPersonalMemory(pi: ExtensionAPI): Promise<void> {
  if (!personalMemoryEligible()) {
    return;
  }

  const config = await loadPersonalMemoryConfig().catch(() => undefined);
  if (config?.personalMemory.enabled !== true) {
    return;
  }

  try {
    await registerSharedMemory(
      pi,
      config.personalMemory.model,
      config.profile?.memory,
      config.display,
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    pi.on("session_start", (_event, ctx) => {
      ctx.ui.notify(`Personal memory unavailable: ${detail}`, "warning");
    });
  }
}
