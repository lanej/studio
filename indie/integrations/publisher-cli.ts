import { requireIntegration } from "./availability.ts";
import { loadConfig } from "../config.ts";
import { run } from "../process.ts";

export async function publisher(cwd: string, ...args: string[]): Promise<unknown> {
  const executable = await requireIntegration(await loadConfig(), "publisher");
  const output = await run(executable, [...args, "--json"], {
    cwd,
    env: {
      ...process.env,
      PUBLISHER_AGENT: "0",
      OCTO_MANAGER_AGENT: "0",
      CODEX_THREAD_ID: undefined,
      PUBLISHER_AGENT_ID: undefined,
      OCTO_MANAGER_AGENT_ID: undefined,
    },
    timeout: 15_000,
  });
  // Publisher authors publication instructions as Markdown, even with --json.
  // All other commands must retain their strict structured-response contract.
  if (args[0] === "pr" && args[1] === "instructions") {
    return output;
  }

  return JSON.parse(output);
}
