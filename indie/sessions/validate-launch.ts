import { ModelRegistry, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { configPath, loadConfig } from "../config.ts";
import { resolveLaunchModel } from "../execution/profile.ts";

export async function validateLaunch(modelRuntime: ModelRuntime, noSession: boolean): Promise<void> {
  const path = configPath();
  const config = await loadConfig(path);
  const registry = new ModelRegistry(modelRuntime);
  const lead = process.env["STUDIO_VALIDATE_LEAD_PROFILE"] === "1" ? config.profile?.lead : undefined;
  const memory =
    config.personalMemory.enabled && !noSession && process.env["STUDIO_ATTEMPT"] === undefined
      ? config.profile?.memory
      : undefined;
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
