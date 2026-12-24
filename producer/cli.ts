import { Command, Option } from "commander";
import { existsSync } from "node:fs";
import manifest from "./package.json" with { type: "json" };
import { startSession } from "@lanej/indie/sessions/launcher.ts";
import { registerRuntimeCommands } from "./runtime/cli.ts";
import { registerExecutionApi } from "./execution-api/cli.ts";

const program = new Command()
  .name("producer")
  .description("Open the Studio conversation or operate the Producer runtime")
  .version(manifest.version)
  .action(async () => {
    await startSession();
  });
program
  .command("lead [args...]")
  .description("Open the Studio conversation")
  .allowUnknownOption()
  .allowExcessArguments()
  .action(async (_args: string[], _options: unknown, command: Command) => {
    await startSession(command.args);
  });

registerRuntimeCommands(program, "producer");
registerExecutionApi(program);
const indieManifest = import.meta.resolve("@lanej/indie/package.json");
const oneSheet = existsSync(new URL("integrations/one-sheet.ts", indieManifest))
  ? await import("@lanej/indie/integrations/one-sheet.ts")
  : undefined;
const parseProgram = oneSheet?.registerOneSheetCommand(program) ?? (() => program.parseAsync());
program.command("protocol", { hidden: true }).action(() => {
  console.log("studio-runtime/2");
});

const review = program.command("review").description("Operate the independent GitHub PR reviewer");
review
  .command("serve")
  .description("Serve the review API on a private Unix socket")
  .requiredOption("--socket <path>", "Path in a private directory for the socket and retained review database")
  .option("--guidelines <owner/repo=path...>", "Read a committed guideline file for a configured GitHub repository")
  .option("--project-guidance <owner/repo...>", "Use target-side project instructions and installed language skills")
  .action(async (options: { socket: string; guidelines?: string[]; projectGuidance?: string[] }) => {
    const { resolve } = await import("node:path");
    const { startReviewService } = await import("./reviews/service.ts");
    const { configuredGuidelines, reviewPullRequest } = await import("./reviews/reviewer.ts");
    const socket = resolve(options.socket);
    const guidelines = configuredGuidelines(options.guidelines ?? []);
    const { githubPullRequest } = await import("./reviews/target.ts");
    const managed = new Set(
      (options.projectGuidance ?? []).map((repo) => {
        const target = githubPullRequest(`https://github.com/${repo}/pull/1`);
        if (!target) throw new Error("Use --project-guidance OWNER/REPO");
        return target.repository;
      }),
    );
    const signal = new AbortController();
    let failure: unknown;
    const stop = () => {
      signal.abort();
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    try {
      const close = await startReviewService(
        socket,
        (url, abort, directory, snapshot, record) =>
          reviewPullRequest(url, directory, guidelines, abort, snapshot, managed, record),
        (error) => {
          failure = error;
          stop();
        },
      );
      try {
        console.log(`Producer review API listening at ${socket}`);
        if (!signal.signal.aborted) {
          await new Promise<void>((resolve) => {
            signal.signal.addEventListener(
              "abort",
              () => {
                resolve();
              },
              { once: true },
            );
          });
        }
      } finally {
        await close();
      }
    } finally {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
    }
    if (failure !== undefined) throw failure;
  });

const topics = {
  "one-sheet":
    oneSheet?.oneSheetGuide ??
    "Use the standalone one-sheet CLI or bind Producer to an Indie package from a Studio checkout that includes OneSheet.",
  scheduling: `# Scheduling approved work

Producer admits eligible beads from configured, enrolled projects. Beads owns readiness and claim state. Studio can approve and hand off a task graph.

- \`producer start\` requests a detached supervisor. Confirm ownership with \`producer status --json\`.
- \`producer stop\` stops admission. Existing task hosts continue and retain ownership.
- \`producer status\` opens the dashboard in a terminal and prints a summary when redirected.
`,
  recovery: `# Recovering approved work

Read the full attempt ID, phase, and retained evidence from \`producer status --json\`.

- \`producer answer ATTEMPT REQUEST --text TEXT\` answers the exact pending operator decision.
- \`producer retry ATTEMPT\` validates the retained claim and checks that the previous writer has settled before queuing a retry.
- \`producer approve-merge ATTEMPT --head SHA\` records approval for the exact reviewed head. Confirm delivery separately in status.
`,
};

program
  .command("skill")
  .description("Read Producer workflow guidance offline")
  .addOption(new Option("--topic <name>", "Read a workflow topic").choices(Object.keys(topics)))
  .action((options: { topic?: keyof typeof topics }) => {
    const guide = `# Producer

Producer runs approved work in isolated checkouts and retains verification and review evidence.

Use \`producer status --json\` for structured observations. A requested start, retry, or merge approval has its own receipt and can settle later.

- \`producer skill --topic scheduling\` for supervisor control and task admission.
- \`producer skill --topic recovery\` for retained attempts and operator decisions.
- \`producer skill --topic one-sheet\` for source-backed PR explanations.`;
    console.log(options.topic === undefined ? guide : topics[options.topic].trimEnd());
  });

try {
  await parseProgram();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
