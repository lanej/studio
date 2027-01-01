import { resolve } from "node:path";
import { configPath, loadConfig } from "../config.ts";
import { stateDirectory } from "../config/state.ts";
import { run } from "../process.ts";

export const producerProtocol = "studio-runtime/2";

export function producerOnPath(): string | null {
  return Bun.which("producer", { PATH: process.env["PATH"] ?? "" });
}

export async function requireProducer(): Promise<string> {
  const executable = producerOnPath();
  if (executable === null) {
    throw new Error("Install Producer and put producer on PATH to run approved work");
  }

  const protocol = await run(executable, ["protocol"]);
  if (protocol.trim() !== producerProtocol) {
    throw new Error("The installed Producer does not support this Studio handoff protocol");
  }

  return executable;
}

function producerEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, STUDIO_STATE_DIR: stateDirectory() };
  if (process.env["STUDIO_CONFIG"] !== undefined) {
    env["STUDIO_CONFIG"] = resolve(configPath());
  }

  return env;
}

export async function startProducer(executable?: string): Promise<void> {
  if (!(await loadConfig()).runtime.enabled) {
    throw new Error("Studio runtime is disabled");
  }

  await run(executable ?? (await requireProducer()), ["start"], { env: producerEnvironment() });
}

export async function showProducerTerminal(args: string[]): Promise<void> {
  const child = Bun.spawn([await requireProducer(), ...args], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: producerEnvironment(),
  });
  const interrupt = () => {
    child.kill("SIGINT");
  };
  const terminate = () => {
    child.kill("SIGTERM");
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    const code = await child.exited;
    if (code !== 0) {
      throw new Error(`Producer exited with code ${String(code)}`);
    }
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}
