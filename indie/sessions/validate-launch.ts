import { ModelRegistry, type ModelRuntime, type parseArgs } from "@earendil-works/pi-coding-agent";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  configPath,
  loadConfig,
  personalMemoryEligible,
  selection as modelSelection,
  type StudioConfig,
} from "../config.ts";
import { resolveLaunchModel } from "../execution/profile.ts";

const launchConfigKey = Symbol.for("studio.lead.launchConfig");
const host = globalThis as typeof globalThis & {
  [launchConfigKey]?: AsyncLocalStorage<StudioConfig>;
};
// Pi can load Studio extensions with a different module loader than the launcher.
const launchConfig = host[launchConfigKey] ?? new AsyncLocalStorage<StudioConfig>();
host[launchConfigKey] = launchConfig;

export async function loadPersonalMemoryConfig(): Promise<StudioConfig> {
  return launchConfig.getStore() ?? loadConfig();
}

export async function createValidatedLeadServices<Services extends { modelRuntime: ModelRuntime }>(
  createServices: () => Promise<Services>,
  args: Pick<ReturnType<typeof parseArgs>, "provider" | "model" | "thinking">,
): Promise<Services> {
  const path = configPath();
  const config = await loadConfig(path);
  const services = await launchConfig.run(config, createServices);
  const registry = new ModelRegistry(services.modelRuntime);
  const lead =
    process.env["STUDIO_VALIDATE_LEAD_PROFILE"] === "1"
      ? modelSelection.parse({
          provider: args.provider,
          model: args.model,
          reasoning: args.thinking,
        })
      : undefined;
  const memory =
    personalMemoryEligible() && config.personalMemory.enabled ? config.profile?.memory : undefined;
  for (const [role, selection] of [
    ["lead", lead],
    ["memory", memory],
  ] as const) {
    if (!selection) {
      continue;
    }

    const result = resolveLaunchModel(registry, role, selection);
    if (result.setting !== undefined) {
      throw new Error(
        `${path}: profile.${role}.${result.setting} = ${JSON.stringify(selection[result.setting])}. ${result.message}`,
      );
    }
  }
  return services;
}
