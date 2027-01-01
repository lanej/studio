import { getAgentDir, ModelRuntime, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  AgentRole,
  DefaultProvider,
  knownProvider,
  requireProfile,
  StudioProfile,
  type ModelSelection,
  type StudioConfig,
} from "../config.ts";
import type { PlanWorkers } from "../planning/plan.ts";

export function runtimeModelAllowed(
  profile: StudioProfile | undefined,
  model: { provider: string; baseUrl: string },
): boolean {
  const provider = knownProvider(model.provider);
  if (profile === StudioProfile.Personal) {
    return provider === DefaultProvider.ChatGPTSubscription;
  }

  if (profile === StudioProfile.Work || provider === DefaultProvider.BedrockMantle) {
    return /^https:\/\/bedrock-mantle\.[a-z0-9-]+\.api\.aws(?:\/|$)/u.test(model.baseUrl);
  }

  return true;
}

export function resolveLaunchModel(
  registry: Pick<ModelRegistry, "find" | "getAll">,
  role: "lead" | "memory",
  selection: ModelSelection,
) {
  const { provider, model: id, reasoning } = selection;
  const reference = `${provider}/${id}`;
  const model = registry.find(provider, id);
  if (
    !model ||
    model.provider !== provider ||
    model.id !== id ||
    (role === "memory" && model.api === "pi-virtual")
  ) {
    const matches = registry
      .getAll()
      .filter(
        (candidate) =>
          candidate.provider === provider &&
          candidate.id.endsWith(`.${id}`) &&
          (role !== "memory" || candidate.api !== "pi-virtual"),
      );
    const [match] = matches;
    const suggestion = matches.length === 1 && match ? ` Did you mean "${match.id}"?` : "";

    return {
      setting: "model",
      message: `${reference} is unavailable. Check the Pi model registry.${suggestion}`,
    } as const;
  }

  if (role === "memory" && !runtimeModelAllowed(undefined, model)) {
    return {
      setting: "provider",
      message: `${reference} has an unsupported provider endpoint. Check its Pi model configuration.`,
    } as const;
  }

  const supported = getSupportedThinkingLevels(model);
  if (!supported.includes(reasoning)) {
    return {
      setting: "reasoning",
      message: `${reference} does not support ${reasoning} reasoning. Supported levels: ${supported.join(", ")}.`,
    } as const;
  }

  return { model } as const;
}

export function profileDigest(config: StudioConfig): string | undefined {
  if (!config.profile) {
    return undefined;
  }

  const executionProfile = { ...config.profile };
  delete executionProfile.memory;
  return createHash("sha256").update(JSON.stringify(executionProfile)).digest("hex");
}

export async function assertRuntimeProfile(
  config: StudioConfig,
  workers: PlanWorkers = {},
  legacyProfile?: StudioProfile,
): Promise<void> {
  const root = getAgentDir();
  const runtime = await ModelRuntime.create({
    authPath: join(root, "auth.json"),
    modelsPath: join(root, "models.json"),
  });
  const roles = requireProfile(config);
  const validate = (label: string, selection: ModelSelection | undefined) => {
    const model = !selection ? undefined : runtime.getModel(selection.provider, selection.model);
    if (
      !model ||
      !runtime.hasConfiguredAuth(model.provider) ||
      !runtimeModelAllowed(legacyProfile, model)
    ) {
      throw new Error(
        `Configure and authenticate the global profile's ${label} model before enabling execution`,
      );
    }

    if (
      selection !== undefined &&
      !getSupportedThinkingLevels(model).includes(selection.reasoning)
    ) {
      throw new Error(
        `${label}: ${selection.provider}/${selection.model} does not support ${selection.reasoning} reasoning`,
      );
    }
  };
  for (const role of [AgentRole.Lead, AgentRole.Worker, AgentRole.Reviewer]) {
    validate(role, roles[role]);
  }
  for (const [task, worker] of Object.entries(workers)) {
    validate(`Task ${task}`, worker);
  }
}
