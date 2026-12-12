import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TerminalScreen } from "@lanej/indie/acceptance/terminal-screen.ts";

const fixture = await mkdtemp(join(tmpdir(), "producer-ui-"));
const launcher = fileURLToPath(new URL("./producer", import.meta.url));
const screen = new TerminalScreen(110, 28);
const config = join(fixture, "studio.json");
const env = {
  ...process.env,
  TERM: "xterm-256color",
  COLORTERM: "truecolor",
  PI_CODING_AGENT_DIR: join(fixture, "agent"),
  STUDIO_CONFIG: config,
  STUDIO_STATE_DIR: join(fixture, "state"),
  STUDIO_PRODUCER_SOCKET: join(fixture, "state", "producer-api", "control.sock"),
};
await writeFile(config, JSON.stringify({ integrations: { zellij: { enabled: false } } }));
async function check(
  args: string[],
  inspect: (terminal: Bun.Terminal, see: (pattern: RegExp) => Promise<void>) => Promise<void>,
) {
  screen.reset();
  const child = Bun.spawn([launcher, ...args], {
    cwd: fixture,
    env,
    terminal: {
      cols: screen.columns,
      rows: screen.rows,
      data(_terminal, data) {
        void screen.feed(data);
      },
    },
  });
  const see = async (pattern: RegExp) => {
    const deadline = Date.now() + 10_000;
    do {
      await screen.settled();
      if (pattern.test(screen.display.join("\n"))) return;
      await Bun.sleep(25);
    } while (child.exitCode === null && Date.now() < deadline);
    throw new Error(`Missing ${pattern.source} in the terminal.\n${screen.display.join("\n")}`);
  };
  try {
    assert.ok(child.terminal);
    await inspect(child.terminal, see);
  } finally {
    child.kill();
    await child.exited;
  }
}

const api = Bun.spawn([launcher, "api", "serve"], { env, stdout: "pipe", stderr: "inherit", cwd: fixture });
try {
  const output = api.stdout.getReader();
  const first = await output.read();
  output.releaseLock();
  assert.match(new TextDecoder().decode(first.value), /Producer execution API listening/u);
  await check(["lead", "--", "--offline", "--no-mcp"], async (terminal, see) => {
    await see(/full startup help/u);
    terminal.write("ready-to-edit");
    await see(/ready-to-edit/u);
    assert.doesNotMatch(screen.display.join("\n"), /No retained attempts/u);
  });
  await check(["status"], async (_terminal, see) => {
    await see(/No retained attempts/u);
    await see(/Esc close/u);
  });
  console.log("The Studio composer and standalone Producer dashboard opened through their native entrypoints.");
} finally {
  if (api.exitCode === null) api.kill("SIGTERM");
  await api.exited;
  screen.dispose();
  await rm(fixture, { recursive: true, force: true });
}
