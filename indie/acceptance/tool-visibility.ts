import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import type { Diagram } from "../diagram/model.ts";
import {
  complete,
  completionSchema,
  fixtureHome,
  messageText,
  PiTerminal,
  root,
  temporary,
  tool,
  writeJson,
} from "./pi-terminal-fixture.ts";

const { values } = parseArgs({
  options: { "context-package": { type: "string" }, output: { type: "string" } },
});
const contextPackage = values["context-package"];
const inspector = "npm:pi-context-view@0.9.0";
const output = values.output === undefined ? undefined : resolve(values.output);

const modelIds = { claude: "claude-sonnet-fixture", gpt: "gpt-5-fixture" };
const searchPrompt = "Find where the intake service writes queue files.";
const editPrompt = "Change the README heading to Queue Monitor.";
const diagramPrompt = "Show me the container boundaries in this repo";
const diagram: Diagram = {
  title: "Queue Monitor boundaries",
  systemId: "queue-monitor",
  view: "container",
  nodes: [
    { id: "queue-monitor", kind: "system", label: "Queue Monitor", detail: "Accepts and runs queued jobs." },
    { id: "intake", kind: "container", label: "Intake service", detail: "Writes queue files from incoming requests." },
    { id: "queue", kind: "container", label: "Queue directory", detail: "Stores jobs for the runner." },
    { id: "runner", kind: "container", label: "Job runner", detail: "Consumes queued jobs." },
  ],
  edges: [
    { from: "intake", to: "queue", label: "Writes queue files" },
    { from: "runner", to: "queue", label: "Reads queued jobs" },
  ],
};

const requestSchema = completionSchema.extend({
  model: z.string(),
  messages: z.array(
    completionSchema.shape.messages.element.extend({
      tool_calls: z
        .array(z.object({ id: z.string(), function: z.object({ name: z.string(), arguments: z.string() }) }))
        .optional(),
    }),
  ),
  tools: z.array(z.looseObject({ function: z.looseObject({ name: z.string(), parameters: z.unknown() }) })),
});
type Request = z.infer<typeof requestSchema>;
type Run = { requests: Request[]; fixtureFailure?: unknown };

function first(run: Run): Request {
  const request = run.requests[0];
  assert.ok(request, "The fixture received no first request");
  return request;
}

function calls(request: Request) {
  return request.messages.flatMap(({ tool_calls }) => tool_calls ?? []).map(({ function: call }) => call);
}

function deliveredNames(request: Request): string[] {
  return request.tools.map(({ function: { name } }) => name);
}

function respond(payload: Request, next: number): Response {
  const user = payload.messages.findLast(({ role }) => role === "user");
  const prompt = user ? messageText(user) : "";
  const last = payload.messages.at(-1);
  const names = deliveredNames(payload);
  const call = (name: string, input: unknown) => {
    assert(names.includes(name), `Fixture cannot call undeclared tool ${name}`);
    return complete(tool(name, input, `call_${String(next)}`), payload.model, "tool_calls");
  };
  const say = (content: string) => complete({ role: "assistant", content }, payload.model);
  if (prompt === editPrompt) return say("Edit schema recorded.");
  if (prompt === searchPrompt) {
    if (last?.role === "tool") {
      assert.match(messageText(last), /intake\.txt/u, "Search result must locate the fixture file");
      return say("Search result verified.");
    }
    return payload.model === modelIds.claude
      ? call("Grep", { pattern: "write queue files", output_mode: "content" })
      : call("rg", { pattern: "write queue files" });
  }
  assert.equal(prompt, diagramPrompt);
  if (last?.role === "tool") {
    if (calls(payload).at(-1)?.name === "tool_search") {
      assert.match(messageText(last), /show_diagram/u, "Discovery must find the C4 inspector from the user prompt");
    } else {
      assert.match(messageText(last), /Diagram shown/u, "The real Studio diagram renderer must accept the graph");
      return say("Diagram result verified.");
    }
  }
  return names.includes("show_diagram")
    ? call("show_diagram", diagram)
    : call("tool_search", { query: diagramPrompt, limit: 1 });
}

async function submit(terminal: PiTerminal, prompt: string): Promise<void> {
  await terminal.send(prompt);
  await terminal.send("\r");
}

const scratch = await temporary("studio-tool-visibility-");
let current: Run | undefined;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const run = current;
    if (!run) return new Response("No active trial", { status: 503 });
    try {
      const payload = requestSchema.parse(await request.json());
      run.requests.push(payload);
      return respond(payload, run.requests.length);
    } catch (error) {
      run.fixtureFailure = error;
      return new Response(String(error), { status: 400 });
    }
  },
});

try {
  const home = join(scratch, "home");
  await mkdir(home);
  const port = server.port;
  assert(port !== undefined && port > 0, "The loopback fixture needs a TCP port");
  const context = await fixtureHome(home, {
    port,
    models: Object.values(modelIds).map((id) => ({ id })),
  });
  await Promise.all([
    writeFile(join(context.project, "README.md"), "# Queue service\n\nIntake writes jobs for the runner.\n"),
    writeFile(join(context.project, "intake.txt"), "Accept HTTP requests and write queue files.\n"),
    writeFile(join(context.project, "runner.txt"), "Read queued jobs from the queue directory.\n"),
  ]);
  if (contextPackage !== undefined) {
    // Populate only this fixture's Pi 1.8.0 temporary npm cache so the pinned CLI reference resolves offline.
    const cacheKey = createHash("sha256").update("npm-").digest("hex").slice(0, 8);
    const modules = join(context.agent, "tmp", "extensions", "npm", cacheKey, "node_modules");
    await mkdir(modules, { recursive: true });
    await cp(resolve(contextPackage), join(modules, "pi-context-view"), { recursive: true });
  }
  const defer = join(scratch, "defer-diagram.ts");
  await writeFile(
    defer,
    `import studio from ${JSON.stringify(join(root, "extension.ts"))};
import { diagramDefinition } from ${JSON.stringify(join(root, "diagram/extension.ts"))};
export default async function (pi) {
  await studio(pi);
  pi.registerTool({ ...diagramDefinition(), exposure: "deferred" });
}
`,
  );

  // The normal Studio launcher always adds its extension. Use the same Pi host with the pilot composition instead.
  const pilotLauncher = join(scratch, "pilot-lead");
  await writeFile(
    pilotLauncher,
    '#!/bin/sh\nset -eu\n[ "$1" = lead ] && [ "$2" = -- ]\nshift 2\nexec "$STUDIO_TOOL_VISIBILITY_PI" "$@"\n',
    { mode: 0o700 },
  );

  const launch = async (
    model: keyof typeof modelIds,
    args: string[],
    initialPrompt: string,
    run: (terminal: PiTerminal) => Promise<void>,
    launcher?: string,
  ): Promise<Run> => {
    const trial: Run = { requests: [] };
    current = trial;
    const terminal = new PiTerminal({
      project: context.project,
      env: {
        PATH: process.env["PATH"],
        HOME: context.env["HOME"],
        PI_CODING_AGENT_DIR: context.agent,
        STUDIO_CONFIG: context.env["STUDIO_CONFIG"],
        STUDIO_STATE_DIR: context.state,
        STUDIO_TOOL_VISIBILITY_PI: join(root, "scripts/pi"),
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        PI_TELEMETRY: "0",
        PI_SKIP_VERSION_CHECK: "1",
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      },
      launcher,
      model: `fixture/${modelIds[model]}`,
      args: [...args, initialPrompt],
      output,
    });
    try {
      await run(terminal);
    } catch (error) {
      throw new Error("Native tool visibility trial failed", { cause: trial.fixtureFailure ?? error });
    } finally {
      await terminal.close();
      current = undefined;
    }
    return trial;
  };

  const searches: Record<string, unknown> = {};
  for (const [model, name] of [
    ["claude", "Grep"],
    ["gpt", "rg"],
  ] as const) {
    const run = await launch(
      model,
      contextPackage === undefined ? [] : ["-e", inspector],
      searchPrompt,
      async (terminal) => {
        await terminal.contains("Search result verified.");
        if (contextPackage !== undefined) {
          const command = "/context injections";
          await terminal.send(`${command}\r`);
          if (
            terminal
              .text()
              .split("\n")
              .some((line) => line.trimEnd() === command)
          )
            await terminal.send("\r");
          await terminal.contains("Context Injections · [Latest Request]");
          await terminal.contains(`tool:${name}`);
          const selected = () =>
            terminal
              .text()
              .split("\n")
              .some((line) => line.trimStart().startsWith("→") && line.includes(`tool:${name} `));
          for (let row = 0; row < 20 && !selected(); row++) await terminal.send("\x1b[B");
          assert(selected(), `Unable to select ${name} in Context Injections`);
          await terminal.send("\r");
          await terminal.contains('"pattern"');
          await terminal.capture(`context-${model}`);
        }
      },
    );
    assert.equal(run.requests.length, 2, "Search uses one tool round trip");
    const followup = run.requests[1];
    assert.ok(followup);
    const [call] = calls(followup);
    assert.equal(call?.name, name);
    assert.match(call.arguments, /write queue files/u);
    const initial = first(run);
    const declaration = initial.tools.find(({ function: definition }) => definition.name === name)?.function;
    assert(declaration !== undefined && declaration.parameters !== undefined, `Missing search parameters for ${name}`);
    searches[model] = {
      model: initial.model,
      declaration,
      observedCall: call,
      contextInjectionsOpened: contextPackage !== undefined,
    };
  }

  const c4: Record<
    string,
    { firstRequestTools: string[]; firstRequestDeclarationBytes: number; diagramRequests: number; calls: string[] }
  > = {};
  for (const exposure of ["direct", "deferred"] as const) {
    const args =
      exposure === "direct"
        ? []
        : ["--no-extensions", "-e", "builtin:tool-search", "-e", defer, "--tools", "+tool_search"];
    const run = await launch(
      "gpt",
      args,
      editPrompt,
      async (terminal) => {
        await terminal.contains("Edit schema recorded.");
        await submit(terminal, diagramPrompt);
        await terminal.contains("Diagram result verified.");
        await terminal.contains("Intake service");
        await terminal.contains("Queue directory");
        await terminal.contains("Job runner");
        await terminal.capture(`c4-${exposure}`);
      },
      exposure === "direct" ? undefined : pilotLauncher,
    );
    const initial = first(run);
    const initialNames = deliveredNames(initial);
    for (const core of ["read", "apply_patch", "shell_command", "rg"])
      assert(initialNames.includes(core), `${core} must remain directly available`);
    assert.equal(initialNames.includes("tool_search"), exposure === "deferred");
    assert.equal(initialNames.includes("show_diagram"), exposure === "direct");
    const last = run.requests.at(-1);
    assert.ok(last);
    const expected = exposure === "deferred" ? ["tool_search", "show_diagram"] : ["show_diagram"];
    assert.deepEqual(
      calls(last).map(({ name }) => name),
      expected,
    );
    assert.deepEqual(JSON.parse(calls(last).at(-1)?.arguments ?? "null"), diagram);
    c4[exposure] = {
      firstRequestTools: initialNames,
      firstRequestDeclarationBytes: Buffer.byteLength(JSON.stringify(initial.tools)),
      diagramRequests: run.requests.length - 1,
      calls: expected,
    };
  }

  const direct = c4["direct"];
  const deferred = c4["deferred"];
  assert.ok(direct && deferred);
  assert.deepEqual(
    deferred.firstRequestTools.toSorted(),
    [...direct.firstRequestTools.filter((name) => name !== "show_diagram"), "tool_search"].sort(),
  );
  assert.equal(deferred.diagramRequests, direct.diagramRequests + 1);
  assert(deferred.firstRequestDeclarationBytes < direct.firstRequestDeclarationBytes);

  const findings = { searches, c4 };
  console.log(JSON.stringify(findings, null, 2));
  if (output !== undefined) {
    await mkdir(output, { recursive: true });
    await writeJson(join(output, "tool-visibility.json"), findings);
  }
} finally {
  await server.stop(true);
  await rm(scratch, { force: true, recursive: true });
}
