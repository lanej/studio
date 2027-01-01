import { spawn } from "node:child_process";
import { constants } from "node:os";
import { join } from "node:path";
import { packageRoot } from "../package-resources.ts";
import { loadConfig } from "../config.ts";
import { leadStartupArt } from "../lead/startup.ts";

// This revision includes the upstream retrieval-only policy, not yet in v0.48.0.
const webAccessPackage =
  "git:github.com/nicobailon/pi-web-access@4427fb2044adcd176ced091dc82ff787f3b039ff";

export async function startSession(args: string[] = []): Promise<void> {
  const { parseArgs } = await import("@earendil-works/pi-coding-agent");
  const pi = parseArgs(args);
  const metadata =
    pi.help === true ||
    pi.version === true ||
    pi.listModels !== undefined ||
    (pi.export ?? "") !== "";
  const config = await loadConfig().catch((error: unknown) => {
    // Pi can print metadata or export a transcript while the Studio config needs repair.
    if (metadata) {
      return undefined;
    }

    throw error;
  });
  const lead = args.every((arg) => arg === "--indie-pane-navigation")
    ? config?.profile?.lead
    : undefined;
  const defaults = !lead
    ? []
    : ["--provider", lead.provider, "--model", lead.model, "--thinking", lead.reasoning];
  const toolDefaults =
    config?.lead.tools.codemode === false ? ["--studio-no-default-codemode"] : [];
  // Only the ordinary lead gets the default. Explicit native resource restrictions take precedence.
  const offline = pi.offline === true || /^(1|true|yes)$/iu.test(process.env["PI_OFFLINE"] ?? "");
  const interactive =
    process.stdin.isTTY &&
    process.stdout.isTTY &&
    pi.mode !== "rpc" &&
    pi.mode !== "json" &&
    pi.print !== true;
  const webAccess =
    config?.lead.tools.web_access === true &&
    interactive &&
    !metadata &&
    !offline &&
    pi.noExtensions !== true &&
    pi.noTools !== true &&
    process.env["STUDIO_ATTEMPT"] === undefined;
  const webExtensions =
    webAccess && pi.extensions?.includes(webAccessPackage) !== true
      ? ["--extension", webAccessPackage]
      : [];
  const art = leadStartupArt();
  const child = spawn(
    join(packageRoot, "scripts/pi"),
    [
      "--studio-lead",
      ...toolDefaults,
      "--extension",
      join(packageRoot, "extension.ts"),
      ...webExtensions,
      ...defaults,
      ...args,
    ],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        STUDIO_VALIDATE_LEAD_PROFILE: lead ? "1" : "",
        STUDIO_LEAD_WEB_PACKAGE: webAccess ? webAccessPackage : "",
        STUDIO_EXPLICIT_LEAD_TOOLS: pi.tools === undefined ? "" : "1",
        ...(webAccess ? { PI_WEB_ACCESS_RETRIEVAL_ONLY: "1" } : {}),
        PI_SKIP_VERSION_CHECK: "1",
        STUDIO_LEAD_STARTUP_ART: art.regular,
        STUDIO_LEAD_STARTUP_IMAGE: join(packageRoot, "resources/studio-startup.png"),
        STUDIO_LEAD_STARTUP_ART_COMPACT: art.compact,
      },
    },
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
