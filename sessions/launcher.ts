import { spawn } from "node:child_process";
import { constants } from "node:os";
import { join } from "node:path";
import { packageRoot } from "../package-resources.ts";
import { loadConfig } from "../config.ts";

const leadStartupArt = [
  "       ________________________",
  "      /   .--o--.              /|",
  "     / o--+     +--o          / |  \u{F0104} Studio",
  "    /_____'--o--'____________/ /",
  "       ________________________",
  "      / [===]                  /|",
  "     /     [====]   [===]     / |  Producer",
  "    /________________________/ /",
  "       ________________________",
  "      / [x] =====    [x] ===   /|",
  "     / [x] =======            / |  Publisher",
  "    /________________________/ /",
].join("\n");

export async function startSession(args: string[] = []): Promise<void> {
  const lead = args.length === 0 ? (await loadConfig()).profile?.lead : undefined;
  const defaults = !lead ? [] : ["--provider", lead.provider, "--model", lead.model, "--thinking", lead.reasoning];
  const child = spawn(
    join(packageRoot, "scripts/pi"),
    ["--extension", join(packageRoot, "extension.ts"), ...defaults, ...args],
    { stdio: "inherit", env: { ...process.env, PI_SKIP_VERSION_CHECK: "1", STUDIO_LEAD_STARTUP_ART: leadStartupArt } },
  );
  const interrupt = (): void => {
    child.kill("SIGINT");
  };
  const terminate = (): void => {
    child.kill("SIGTERM");
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        process.exitCode = code ?? (signal === null ? 1 : 128 + constants.signals[signal]);
        resolve();
      });
    });
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}
