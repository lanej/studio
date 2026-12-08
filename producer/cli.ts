import { Command, Option } from "commander";
import manifest from "./package.json" with { type: "json" };
import { startSession } from "@lanej/studio/sessions/launcher.ts";
import { registerRuntimeCommands } from "./runtime/cli.ts";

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
program.command("protocol", { hidden: true }).action(() => {
  console.log("studio-runtime/1");
});

const topics = {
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
- \`producer skill --topic recovery\` for retained attempts and operator decisions.`;
    console.log(options.topic === undefined ? guide : topics[options.topic].trimEnd());
  });

try {
  await program.parseAsync();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
