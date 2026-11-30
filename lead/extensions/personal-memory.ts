import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../../config.ts";

const hermesPackage = "pi-hermes-memory";

function isMemoryExtension(value: unknown): value is { default: (pi: ExtensionAPI) => void } {
  return typeof value === "object" && value !== null && "default" in value && typeof value.default === "function";
}

export async function registerPersonalMemory(pi: ExtensionAPI): Promise<void> {
  if (process.env["STUDIO_ATTEMPT"] !== undefined || process.argv.includes("--no-session")) return;
  const config = await loadConfig().catch(() => undefined);
  if (config?.personalMemory.enabled !== true) return;

  try {
    const extension: unknown = await import(hermesPackage);
    if (!isMemoryExtension(extension)) throw new Error("Hermes did not export an extension.");
    extension.default(pi);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    pi.on("session_start", (_event, ctx) => {
      ctx.ui.notify(`Personal memory unavailable: ${detail}`, "warning");
    });
  }
}
