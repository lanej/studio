import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { completeSimple } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type HermesModelConfig = {
  llmModelOverride?: string;
  llmFallbackModels?: string[];
  llmThinkingOverride?: ModelThinkingLevel;
};

interface HermesConfig extends HermesModelConfig {
  memoryDir?: string;
  memoryMode: "policy-only" | "legacy-inject";
  reviewTransport: "direct" | "subprocess";
  disableSubprocess?: boolean;
  reviewRecentMessages: number;
  flushRecentMessages: number;
  usageHitTrackingEnabled?: boolean;
}

interface HermesStore {
  loadFromDisk(): Promise<void>;
  getUserEntries(): string[];
  getMemoryEntries(): string[];
  getAllFailureEntries(): string[];
}

interface HermesDatabase {
  setOpenGuard(guard: () => void): void;
  close(): void;
}

type MemoryContext = Pick<ExtensionContext, "cwd"> &
  Partial<Pick<ExtensionContext, "sessionManager">>;

export type MemoryHistory = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>;

export interface MemoryChange {
  target: "user" | "memory" | "failure";
  removed: string[];
  added: string[];
}

type FilterMessages = (entries: MemoryHistory) => MemoryHistory;

type EnsureReady = (ctx: MemoryContext, signal?: AbortSignal) => Promise<void>;

type DirectContext = Pick<ExtensionContext, "model" | "modelRegistry" | "sessionManager"> &
  Partial<Pick<ExtensionContext, "ui">>;

type RunDirect = (
  ctx: DirectContext,
  store: HermesStore,
  projectStore: HermesStore | null,
  options: {
    config: HermesModelConfig;
    systemPrompt: string;
    userPrompt: string;
    signal?: AbortSignal;
  },
  database?: HermesDatabase | null,
  projectName?: string | null,
  deps?: { completeSimple?: typeof completeSimple },
) => Promise<{ ok: boolean; appliedCount: number; fallbackReason?: string; error?: string }>;

interface MemoryInitialization {
  ensure: EnsureReady;
  run<T>(ctx: MemoryContext, work: () => Promise<T> | T, signal?: AbortSignal): Promise<T>;
  close(): Promise<void>;
}

type HermesModules = {
  config: { loadConfig(): HermesConfig };
  constants: { buildMemoryTargetRoutingGuidance(hasProjectStore: boolean): string };
  "handlers/background-review": {
    setupBackgroundReview(
      pi: ExtensionAPI,
      store: HermesStore,
      projectStore: null,
      config: HermesConfig,
      options: {
        dbManager: HermesDatabase;
        ensureMemoryReady: EnsureReady;
        deps: {
          runDirectReview: RunDirect;
          filterMessages: FilterMessages;
          notifyChanges(ctx: ExtensionContext, changes: MemoryChange[]): void;
        };
      },
    ): void;
  };
  "handlers/review-memory-ops": { runDirectMemoryCompletion: RunDirect };
  "handlers/session-flush": {
    setupSessionFlush(
      pi: ExtensionAPI,
      store: HermesStore,
      projectStore: null,
      config: HermesConfig,
      database: HermesDatabase,
      projectName: null,
      deps: {
        ensureMemoryReady: EnsureReady;
        runDirectMemoryCompletion: RunDirect;
        filterMessages: FilterMessages;
      },
    ): void;
  };
  "handlers/sync-markdown-memories": {
    syncMarkdownMemoriesToSqlite(
      database: HermesDatabase,
      directory: string,
      projectsDirectory: undefined,
      agentDirectory: string,
      options: { onlyProjects: string[] },
    ): Promise<unknown>;
  };
  "memory-initialization": {
    createMemoryInitializer(
      prepare: () => Promise<void>,
      load: () => Promise<void>,
    ): MemoryInitialization;
    withMemoryInitialization(
      pi: ExtensionAPI,
      initializer: Pick<MemoryInitialization, "run">,
    ): ExtensionAPI;
  };
  paths: { AGENT_ROOT: string };
  "store/db": {
    DatabaseManager: new (directory: string) => HermesDatabase;
    DATABASE_CLOSED_MESSAGE: string;
  };
  "store/memory-store": { MemoryStore: new (config: HermesConfig) => HermesStore };
  "tools/memory-search-tool": {
    registerMemorySearchTool(
      pi: ExtensionAPI,
      database: HermesDatabase,
      options: { usageTrackingEnabled?: boolean },
    ): void;
  };
  "tools/memory-tool": {
    registerMemoryTool(
      pi: ExtensionAPI,
      store: HermesStore,
      projectStore: null,
      database: HermesDatabase,
    ): void;
  };
};

function matchesHermesExports<Module>(
  candidate: unknown,
  functions: readonly (keyof Module & string)[],
  strings: readonly (keyof Module & string)[],
): candidate is Module {
  if (typeof candidate !== "object" || candidate === null) {
    return false;
  }

  return (
    functions.every((name) => typeof Reflect.get(candidate, name) === "function") &&
    strings.every((name) => typeof Reflect.get(candidate, name) === "string")
  );
}

async function loadHermesModule<Name extends keyof HermesModules>(
  name: Name,
  functions: readonly (keyof HermesModules[Name] & string)[],
  strings: readonly (keyof HermesModules[Name] & string)[] = [],
): Promise<HermesModules[Name]> {
  const module: unknown = await import(`pi-hermes-memory/src/${name}.ts`);
  if (!matchesHermesExports<HermesModules[Name]>(module, functions, strings)) {
    throw new Error(`Hermes module ${name} has incompatible exports.`);
  }

  return module;
}

export async function loadHermesMemory() {
  const [
    config,
    constants,
    review,
    direct,
    flush,
    sync,
    initialization,
    paths,
    database,
    store,
    searchTool,
    memoryTool,
  ] = await Promise.all([
    loadHermesModule("config", ["loadConfig"]),
    loadHermesModule("constants", ["buildMemoryTargetRoutingGuidance"]),
    loadHermesModule("handlers/background-review", ["setupBackgroundReview"]),
    loadHermesModule("handlers/review-memory-ops", ["runDirectMemoryCompletion"]),
    loadHermesModule("handlers/session-flush", ["setupSessionFlush"]),
    loadHermesModule("handlers/sync-markdown-memories", ["syncMarkdownMemoriesToSqlite"]),
    loadHermesModule("memory-initialization", [
      "createMemoryInitializer",
      "withMemoryInitialization",
    ]),
    loadHermesModule("paths", [], ["AGENT_ROOT"]),
    loadHermesModule("store/db", ["DatabaseManager"], ["DATABASE_CLOSED_MESSAGE"]),
    loadHermesModule("store/memory-store", ["MemoryStore"]),
    loadHermesModule("tools/memory-search-tool", ["registerMemorySearchTool"]),
    loadHermesModule("tools/memory-tool", ["registerMemoryTool"]),
  ]);

  return {
    ...config,
    ...constants,
    ...review,
    ...direct,
    ...flush,
    ...sync,
    ...initialization,
    ...paths,
    ...database,
    ...store,
    ...searchTool,
    ...memoryTool,
  };
}
