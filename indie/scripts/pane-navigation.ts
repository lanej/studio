import { loadConfig } from "../config.ts";

const config = await loadConfig().catch(() => undefined);
process.exit(config?.integrations.zellij.enabled === true ? 0 : 1);
