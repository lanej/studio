import { ModelRegistry, type ModelRuntime, type parseArgs } from "@earendil-works/pi-coding-agent";
import { configPath, loadConfig, personalMemoryEligible, selection as modelSelection } from "../config.ts";
import { resolveLaunchModel } from "../execution/profile.ts";

export async function validateLaunch(
  modelRuntime: ModelRuntime,
  args: Pick<ReturnType<typeof parseArgs>, "provider" | "model" | "thinking">,
): Promise<void> {
  // The fenced checkpoint host needs to restore its retained session even if the config changed.
  if (process.env["STUDIO_ACTIVATION_CHECKPOINT"] !== undefined) return;
  const path = configPath();
  const config = personalMemoryEligible() ? await loadConfig(path) : undefined;
  const registry = new ModelRegistry(modelRuntime);
  const lead =
    process.env["STUDIO_VALIDATE_LEAD_PROFILE"] === "1"
      ? modelSelection.parse({ provider: args.provider, model: args.model, reasoning: args.thinking })
      : undefined;
  const memory = config?.personalMemory.enabled === true ? config.profile?.memory : undefined;
  for (const [role, selection] of [
    ["lead", lead],
    ["memory", memory],
  ] as const) {
    if (!selection) continue;
    const result = resolveLaunchModel(registry, role, selection);
    if (result.setting !== undefined) {
      throw new Error(
        `${path}: profile.${role}.${result.setting} = ${JSON.stringify(selection[result.setting])}. ${result.message}`,
      );
    }
  }
}
