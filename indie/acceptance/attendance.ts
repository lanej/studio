import assert from "node:assert/strict";
import { access, rm } from "node:fs/promises";
import { join } from "node:path";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { z } from "zod";
import { run } from "../process.ts";
import {
  complete,
  completionSchema,
  fixtureHome,
  messageText,
  outputArgument,
  PiTerminal,
  temporary,
  tool,
  type Completion,
} from "./pi-terminal-fixture.ts";

const home = await temporary("studio-attendance-");
const requests: Completion[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const parsed = completionSchema.parse(await request.json());
    requests.push(parsed);
    if (requests.length === 1)
      return complete(
        tool("ask_user_question", { question: "Choose an irreversible option", options: [] }),
        "tiny",
        "tool_calls",
      );
    return complete({ role: "assistant", content: "Attended reply accepted." });
  },
});

let terminal: PiTerminal | undefined;
try {
  const port = server.port;
  if (port === undefined) throw new Error("The attendance fixture has no HTTP port");
  const { project, env } = await fixtureHome(home, { port });
  terminal = new PiTerminal({ project, env, output: outputArgument() });
  const view = terminal;
  await view.wait(() => view.text().includes("Auto-trim idle"), "lead footer is ready");
  const footer = () => view.screen.rowText(view.screen.rows - 1);
  assert.doesNotMatch(footer(), /Attended/u);
  await view.send("/attendance\r");
  await view.wait(() => view.text().includes("Attendance is Attended"), "default attendance is still queryable");
  await view.send("/attendance unattended Run the fixture and retain any blocker\r");
  await view.wait(() => view.text().includes("Decision requires an operator"), "decision ends the unattended turn");
  assert.match(requests[0]?.messages.map(messageText).join("\n") ?? "", /Attendance is Unattended/u);
  assert.match(footer(), /Unattended/u);
  await view.capture("unattended-decision");

  await view.send("Do not deliver this guidance\r");
  await view.wait(() => view.text().includes("Switch to Attended to interact"), "unattended input is refused");
  assert.equal(requests.length, 1, "Attempted interaction must not start or steer a provider turn");
  for (const prefix of ["!", "!!"]) {
    const marker = prefix === "!" ? "shell-visible" : "shell-excluded";
    const offset = view.raw.length;
    await view.send(`${prefix}touch ${marker}\r`);
    await view.wait(
      () =>
        stripTerminalSequences(view.raw.subarray(offset).toString()).includes(
          "Switch to Attended before running a shell command.",
        ),
      "unattended shell input is refused",
    );
    await assert.rejects(access(join(project, marker)), { code: "ENOENT" });
  }
  const inventory = await run(process.execPath, [join(import.meta.dir, "../scripts/lifecycle.mjs"), "inventory"], {
    env,
  });
  const target = z
    .object({
      targets: z.array(
        z.object({
          admitted_bash_dispatches: z.number().optional(),
          uncertain_bash_authority: z.boolean().optional(),
          sessions: z.array(z.object({ cwd: z.string() })).optional(),
        }),
      ),
    })
    .parse(JSON.parse(inventory))
    .targets.find((item) => item.sessions?.some((session) => session.cwd === project) === true);
  assert.ok(target, "The attendance fixture has a native activation target");
  assert.equal(target.admitted_bash_dispatches, 0);
  assert.equal(target.uncertain_bash_authority, false);

  await view.send("/attendance attended\r");
  await view.send("!!touch shell-attended\r");
  await view.wait(
    async () =>
      await access(join(project, "shell-attended")).then(
        () => true,
        () => false,
      ),
    "attended shell input runs",
  );
  await view.send("The operator is back\r");
  await view.wait(() => view.text().includes("Attended reply accepted."), "attended mode restores the Studio composer");
  assert.match(requests[1]?.messages.map(messageText).join("\n") ?? "", /Attendance is Attended/u);
  assert.doesNotMatch(requests[1]?.messages.map(messageText).join("\n") ?? "", /Do not deliver this guidance/u);
  assert.doesNotMatch(footer(), /Attended|Unattended/u);
  await view.capture("attended-resumed");
  await view.send("/trim\r");
  await view.wait(() => view.text().includes("Trim requested · next prompt"), "manual trim is pending");
  assert.equal(requests.length, 2, "Trim alone does not send a provider request");
  await view.capture("trim-requested");
  await view.send("Continue the fixture\r");
  await view.wait(() => view.text().includes("Trim: no eligible reads"), "manual trim reports no eligible reads");
  assert.equal(requests.length, 3);
  await view.capture("trim-no-benefit");
  console.log(
    "Unattended execution retained a decision, blocked user input, and resumed in the same Studio conversation.",
  );
} finally {
  try {
    await terminal?.close();
  } finally {
    await server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
}
