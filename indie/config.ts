import { mermaidBackground, mermaidTheme } from "./diagram/mermaid-theme.ts";
import { parse } from "smol-toml";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, isAbsolute } from "node:path";
import { z } from "zod";
import { defaultConfigPaths } from "./config/paths.ts";
import { defaultPaneKeybindings, paneKeybindingsSchema } from "./pane-keybindings-config.ts";

/** Provider restrictions on attempts written before the global profile. */
export enum StudioProfile {
  Work = "work",
  Personal = "personal",
}

export const studioProfileSchema = z.enum(StudioProfile).optional();

export enum AgentRole {
  Lead = "lead",
  Worker = "worker",
  Reviewer = "reviewer",
  Explorer = "explorer",
}

export enum DefaultProvider {
  BedrockMantle = "bedrock-mantle",
  ChatGPTSubscription = "openai-codex",
}

export enum ReasoningLevel {
  Off = "off",
  Minimal = "minimal",
  Low = "low",
  Medium = "medium",
  High = "high",
  ExtraHigh = "xhigh",
}

export enum ModelCapability {
  Fast = "fast",
  Standard = "standard",
  Advanced = "advanced",
}

export function knownProvider(value: string): DefaultProvider | undefined {
  return z.enum(DefaultProvider).safeParse(value).data;
}

const modelIdentity = z.strictObject({
  provider: z.string().min(1),
  model: z.string().min(1),
});
export const selection = modelIdentity.extend({
  reasoning: z.enum(ReasoningLevel),
});

export type ModelSelection = z.infer<typeof selection>;

export const taskAssignmentSchema = z.strictObject({
  capability: z.enum(ModelCapability),
  reasoning: z.enum(ReasoningLevel),
});

export type TaskAssignment = z.infer<typeof taskAssignmentSchema>;

const profile = z
  .object({
    [AgentRole.Lead]: selection,
    [AgentRole.Worker]: selection,
    [AgentRole.Reviewer]: selection,
    [AgentRole.Explorer]: selection,
    memory: selection.optional(),
    workerModels: z
      .strictObject({
        [ModelCapability.Fast]: modelIdentity.optional(),
        [ModelCapability.Advanced]: modelIdentity.optional(),
      })
      .default({}),
  })
  .strict();
const optionalIntegration = (executable: string) =>
  z
    .object({
      enabled: z.boolean().default(false),
      executable: z
        .string()
        .min(1)
        .refine(
          (value) => !value.includes("/") || isAbsolute(value),
          "Use an executable name or absolute path",
        )
        .default(executable),
    })
    .strict();
export const defaultMinSplitColumns = 40;
export const defaultDisplayRefresh = {
  tasks_ms: 5_000,
  runtime_status_ms: 5_000,
  git_footer_ms: 8_000,
  worker_view_ms: 650,
  supervision_ms: 1_500,
};
export const defaultVerificationTimeoutMs = 120_000;
export const defaultMermaidLabelCellRatio = 0.9;
export const defaultMermaidTimeoutMs = 45_000;
export const maximumMermaidTimeoutMs = 120_000;
const mermaidPreset = z.enum(["default", "forest", "dark", "neutral", "base"]);
export const defaultMermaidAppearance = {
  theme: mermaidPreset.parse(mermaidTheme.theme),
  background: mermaidBackground,
};
const rgb = z.string().regex(/^#[0-9a-f]{6}$/iu);
const refreshInterval = z.number().int().min(1_000).max(60_000);
const terminalTheme = z.strictObject({
  base: z.string().min(1).default("sage-midnight"),
  appearance: z.enum(["dark", "light"]).optional(),
  colors: z.record(z.string(), rgb).default({}),
  vars: z.record(z.string().min(1), rgb).optional(),
  export: z
    .strictObject({ pageBg: rgb.optional(), cardBg: rgb.optional(), infoBg: rgb.optional() })
    .optional(),
});
const mermaidAppearance = z.strictObject({
  theme: mermaidPreset.default(defaultMermaidAppearance.theme),
  background: rgb.default(defaultMermaidAppearance.background),
  min_label_cell_ratio: z.number().min(0.5).max(2).default(defaultMermaidLabelCellRatio),
  timeout_ms: z.number().int().positive().max(maximumMermaidTimeoutMs).optional(),
  executable: z
    .string()
    .trim()
    .min(1)
    .refine(
      (value) => !value.includes("/") || isAbsolute(value),
      "Use an executable name or absolute path",
    )
    .optional(),
});

export const serviceSchema = z
  .object({
    url: z.url(),
    projectId: z.uuid(),
    reviewOnly: z.boolean().optional(),
    tokenFile: z.string().refine(isAbsolute).optional(),
  })
  .strict();
const skillName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);
const names = z.array(skillName).max(32);
export const guidancePolicy = z.strictObject({
  mode: z.enum(["shadow", "enforce"]),
  rules: z
    .array(
      z.strictObject({
        match: z
          .string()
          .min(1)
          .max(256)
          .refine((pattern) => !isAbsolute(pattern) && !pattern.split("/").includes("..")),
        role: z.enum(["worker", "reviewer", "both"]).default("both"),
        required: names.default([]),
        optional: names.default([]),
      }),
    )
    .max(64)
    .default([]),
  shared: z
    .strictObject({
      root: z.string().refine(isAbsolute),
      commit: z.string().regex(/^[a-f0-9]{40}$/u),
      worker: names.default([]),
      reviewer: names.default([]),
    })
    .optional(),
});

export type GuidancePolicy = z.infer<typeof guidancePolicy>;

export const runtimeProjectSchema = z
  .object({
    root: z.string().refine(isAbsolute),
    source: serviceSchema,
    base: z.string().min(1),
    guidance: guidancePolicy.optional(),
    merge: z.boolean().default(false),
    beadsWorkspace: z.string().refine(isAbsolute),
    beadsExecutable: z.string().min(1).default("bd"),
    beadsDatabase: z.string().min(1),
    verificationReadPaths: z.array(z.string().refine(isAbsolute)).default([]),
    verificationTimeoutMs: z.number().int().min(1_000).max(3_600_000).optional(),
  })
  .strict();

const defaultToolSearchRoutes = ["*"];

export const configSchema = z
  .object({
    lead: z
      .strictObject({
        tools: z
          .strictObject({
            codemode: z.boolean().default(true),
            web_access: z.boolean().default(true),
            compact_shell_results: z.boolean().default(true),
            tool_search_routes: z
              .array(z.string().regex(/^(?:\*|[^/]+\/.+)$/u))
              .default(defaultToolSearchRoutes),
          })
          .prefault({}),
      })
      .prefault({}),
    keybindings: paneKeybindingsSchema,
    installation: z
      .strictObject({ releases: z.strictObject({ keep: z.unknown() }).optional() })
      .transform(() => undefined)
      .optional(),
    runtime: z
      .object({
        enabled: z.boolean().default(false),
        concurrency: z.number().int().min(1).max(3).default(2),
        pollMs: z.number().int().min(1000).max(60000).default(5000),
        projects: z.array(runtimeProjectSchema).default([]),
      })
      .strict()
      .default({ enabled: false, concurrency: 2, pollMs: 5000, projects: [] }),
    integrations: z
      .object({
        zellij: optionalIntegration("zellij")
          .extend({ promptPane: z.enum(["tiled", "floating"]).default("tiled") })
          .prefault({}),
        neovim: optionalIntegration("nvim").prefault({}),
        conversationApi: z.strictObject({ enabled: z.boolean().default(true) }).prefault({}),
        worktrees: optionalIntegration("stagehand")
          .prefault({})
          .transform((integration) =>
            integration.executable === "worktree"
              ? { ...integration, executable: "stagehand" }
              : integration,
          ),
        publisher: optionalIntegration("publisher").optional(),
        octo: optionalIntegration("publisher").optional(),
        oneSheet: optionalIntegration("one-sheet").prefault({}),
      })
      .strict()
      .prefault({})
      .transform(({ publisher, octo, ...integrations }) => {
        const configured = publisher ?? octo ?? { enabled: false, executable: "publisher" };

        return {
          ...integrations,
          publisher:
            configured.executable === "octo-manager"
              ? { ...configured, executable: "publisher" }
              : configured,
        };
      }),
    display: z
      .strictObject({
        startup: z.enum(["auto", "studio-only"]).default("auto"),
        min_split_columns: z.number().int().positive().default(defaultMinSplitColumns),
        inline_diagnostics: z.boolean().default(true),
        theme: terminalTheme.optional(),
        mermaid: mermaidAppearance.prefault({}),
        refresh: z
          .strictObject({
            tasks_ms: refreshInterval.default(defaultDisplayRefresh.tasks_ms),
            runtime_status_ms: refreshInterval.default(defaultDisplayRefresh.runtime_status_ms),
            git_footer_ms: refreshInterval.default(defaultDisplayRefresh.git_footer_ms),
            worker_view_ms: z
              .number()
              .int()
              .min(500)
              .max(60_000)
              .default(defaultDisplayRefresh.worker_view_ms),
            supervision_ms: refreshInterval.default(defaultDisplayRefresh.supervision_ms),
          })
          .prefault({}),
        added_background: z
          .string()
          .regex(/^#[0-9a-f]{6}$/iu)
          .optional(),
        removed_background: z
          .string()
          .regex(/^#[0-9a-f]{6}$/iu)
          .optional(),
      })
      .prefault({}),
    lsp: z
      .object({ enabled: z.boolean().default(true) })
      .strict()
      .default({ enabled: true }),
    delegation: z
      .object({ enabled: z.boolean().default(true), background: z.boolean().default(true) })
      .strict()
      .prefault({}),
    personalMemory: z
      .strictObject({
        enabled: z.boolean().default(false),
        model: z.string().trim().min(1).optional(),
      })
      .prefault({}),
    archives: z
      .object({
        database: z.string().refine(isAbsolute, "Use an absolute archive database path").optional(),
      })
      .strict()
      .default({}),
    idleCompaction: z
      .object({
        enabled: z.boolean().default(true),
        idleMs: z.number().int().min(1000).max(86_400_000).default(300_000),
        minimumContextPercent: z.number().min(1).max(100).default(60),
      })
      .strict()
      .default({ enabled: true, idleMs: 300_000, minimumContextPercent: 60 }),
    idleTrim: z
      .object({
        enabled: z.boolean().default(true),
        cacheTtlMsByRoute: z
          .record(z.string().regex(/^[^/]+\/.+$/u), z.number().int().positive())
          .default({}),
      })
      .strict()
      .prefault({}),
    mantleCacheTrace: z.strictObject({ enabled: z.boolean().default(false) }).prefault({}),
    beads: z
      .object({
        workspace: z.string().refine(isAbsolute, "Use an absolute Beads workspace path"),
        database: z.string().min(1),
        branch: z.string().min(1),
        executable: z.string().min(1).default("bd"),
      })
      .strict()
      .optional(),
    beadsService: z
      .object({
        url: z.url(),
        projectId: z.uuid(),
        reviewOnly: z.boolean().optional(),
        tokenFile: z.string().refine(isAbsolute, "Use an absolute token-file path").optional(),
      })
      .strict()
      .optional(),
    profile: profile.optional(),
  })
  .strict();

export type StudioConfig = z.infer<typeof configSchema>;

export function requireProfile(config: StudioConfig): NonNullable<StudioConfig["profile"]> {
  if (!config.profile) {
    throw new Error("Configure the global Studio profile; see indie config --example");
  }

  return config.profile;
}

/** A missing optional tier can be displayed while a draft is still being edited. */
export function configuredWorker(
  profile: StudioConfig["profile"],
  assignment?: TaskAssignment,
): ModelSelection | undefined {
  if (!profile || !assignment) {
    return profile?.worker;
  }

  const model =
    assignment.capability === ModelCapability.Standard
      ? profile.worker
      : profile.workerModels[assignment.capability];
  return model && { ...model, reasoning: assignment.reasoning };
}

export function workerForTask(
  roles: z.infer<typeof profile>,
  assignment?: TaskAssignment,
): ModelSelection {
  const worker = configuredWorker(roles, assignment);
  if (!worker) {
    throw new Error(
      `Configure the ${assignment?.capability ?? ModelCapability.Standard} worker model first`,
    );
  }

  return worker;
}

export function personalMemoryEligible(): boolean {
  return process.env["STUDIO_ATTEMPT"] === undefined && !process.argv.includes("--no-session");
}

export function configPath(): string {
  const explicit = process.env["STUDIO_CONFIG"];
  if (explicit !== undefined) {
    return explicit;
  }

  const { toml, json } = defaultConfigPaths();
  return existsSync(toml) || !existsSync(json) ? toml : json;
}

export async function loadConfig(path = configPath()): Promise<StudioConfig> {
  try {
    const contents = await readFile(path, "utf8");
    return configSchema.parse(extname(path) === ".toml" ? parse(contents) : JSON.parse(contents));
  } catch (error) {
    if (
      z.object({ code: z.literal("ENOENT") }).safeParse(error).success &&
      path === configPath() &&
      process.env["STUDIO_CONFIG"] === undefined
    ) {
      return configSchema.parse({});
    }

    if (
      error instanceof z.ZodError &&
      error.issues.some((issue) => {
        if (issue.code !== "unrecognized_keys") {
          return false;
        }

        const { path } = issue;

        return (
          (path.length === 0 && issue.keys.includes("profiles")) ||
          (path[0] === "runtime" &&
            path[1] === "projects" &&
            path.length === 3 &&
            issue.keys.includes("profile"))
        );
      })
    ) {
      throw new Error(
        `Cannot load Studio configuration ${path}: Move your model settings into the global profile and remove profiles and runtime.projects[].profile. See indie config --example.`,
        { cause: error },
      );
    }

    throw new Error(
      `Cannot load Studio configuration ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

const roles = (provider: string, model: string) => ({
  [AgentRole.Lead]: {
    provider,
    model,
    reasoning: ReasoningLevel.High,
  },
  [AgentRole.Worker]: {
    provider,
    model,
    reasoning: ReasoningLevel.Medium,
  },
  [AgentRole.Reviewer]: {
    provider,
    model,
    reasoning: ReasoningLevel.Medium,
  },
  [AgentRole.Explorer]: {
    provider,
    model,
    reasoning: ReasoningLevel.Low,
  },
  memory: {
    provider,
    model,
    reasoning: ReasoningLevel.Low,
  },
});

export const exampleConfig = {
  lead: {
    tools: {
      codemode: true,
      web_access: true,
      compact_shell_results: true,
      tool_search_routes: defaultToolSearchRoutes,
    },
  },
  keybindings: defaultPaneKeybindings,
  runtime: { enabled: false, concurrency: 2, pollMs: 5000, projects: [] },
  display: {
    min_split_columns: defaultMinSplitColumns,
    inline_diagnostics: true,
    theme: { base: "sage-midnight", appearance: "dark", colors: { accent: "#ACC8B7" } },
    mermaid: {
      ...defaultMermaidAppearance,
      min_label_cell_ratio: defaultMermaidLabelCellRatio,
      timeout_ms: defaultMermaidTimeoutMs,
      executable: "mmdc",
    },
    refresh: defaultDisplayRefresh,
  },
  lsp: { enabled: true },
  integrations: {
    zellij: { enabled: true, executable: "zellij", promptPane: "tiled" },
    neovim: { enabled: false, executable: "nvim" },
    conversationApi: { enabled: true },
    worktrees: { enabled: true, executable: "stagehand" },
    publisher: { enabled: true, executable: "publisher" },
    oneSheet: { enabled: false, executable: "one-sheet" },
  },
  delegation: { enabled: true, background: true },
  personalMemory: { enabled: false },
  idleCompaction: { enabled: true, idleMs: 300_000, minimumContextPercent: 60 },
  idleTrim: { enabled: true },
  mantleCacheTrace: { enabled: false },
  beadsService: {
    url: "http://127.0.0.1:8790",
    projectId: "11111111-1111-4111-8111-111111111111",
  },
  profile: roles(DefaultProvider.ChatGPTSubscription, "gpt-6.1-sol"),
};
