import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import {
  complete,
  completionSchema,
  fixtureHome,
  messageText,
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
  terminal = new PiTerminal({ project, env });
  const view = terminal;
  await view.wait(() => view.text().includes("Attended"), "default attendance");
  await view.send("/attendance unattended Run the fixture and retain any blocker\r");
  await view.wait(() => view.text().includes("Decision requires an operator"), "decision ends the unattended turn");
  assert.match(requests[0]?.messages.map(messageText).join("\n") ?? "", /Attendance is Unattended/u);
  assert.match(view.text(), /Unattended/u);

  await view.send("Do not deliver this guidance\r");
  await view.wait(() => view.text().includes("Switch to Attended to interact"), "unattended input is refused");
  assert.equal(requests.length, 1, "Attempted interaction must not start or steer a provider turn");

  await view.send("/attendance attended\r");
  await view.send("The operator is back\r");
  await view.wait(() => view.text().includes("Attended reply accepted."), "attended mode restores the Studio composer");
  assert.match(requests[1]?.messages.map(messageText).join("\n") ?? "", /Attendance is Attended/u);
  assert.doesNotMatch(requests[1]?.messages.map(messageText).join("\n") ?? "", /Do not deliver this guidance/u);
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
