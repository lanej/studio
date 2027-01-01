import type { Command } from "commander";
import { loadConfig } from "../config.ts";
import { integrationStatus } from "./availability.ts";

export const oneSheetGuide = `# OneSheet

Install OneSheet from the Studio collection with \`just install-one-sheet\` and set \`integrations.oneSheet.enabled = true\` in Studio's config.toml. Check executable availability with \`indie doctor\`.

Invoke \`indie one-sheet\` or \`producer one-sheet\` with the same arguments as \`one-sheet\`. Start with \`analyze PR_URL --output CAPTURE\` for an existing GitHub PR. Confirm its head and base, then use \`map\`, \`focus\`, and \`source\` to verify specific declarations and source ranges. Use \`style\` and \`render\` to produce the reviewer-facing diagram and commit-pinned citations. The caller authors the explanation and hands the finished PR description to Publisher when publication is authorized.

When OneSheet is unavailable, use the local Git diff and observed verification. Unresolved calls and unsupported languages require direct evidence before making structural claims.
`;

async function runOneSheet(args: string[]): Promise<void> {
  const status = await integrationStatus(await loadConfig(), "oneSheet");
  if (!status.available) {
    console.error(
      JSON.stringify({ error: { code: "one_sheet_unavailable", message: status.reason } }),
    );
    process.exitCode = 1;
    return;
  }

  try {
    const child = Bun.spawn([status.executable, ...args], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    process.exitCode = await child.exited;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ error: { code: "one_sheet_launch_failed", message } }));
    process.exitCode = 1;
  }
}

export function registerOneSheetCommand(program: Command): () => Promise<void> {
  program
    .command("one-sheet [args...]")
    .description("Run the optional OneSheet PR evidence CLI with its native arguments and output")
    .allowUnknownOption()
    .allowExcessArguments()
    .action(async (_args: string[], _options: unknown, command: Command) => {
      await runOneSheet(command.args);
    });

  return async () => {
    // The native CLI owns its flags, including --help, --version and the -- delimiter.
    if (process.argv[2] === "one-sheet") {
      await runOneSheet(process.argv.slice(3));
    } else {
      await program.parseAsync();
    }
  };
}
