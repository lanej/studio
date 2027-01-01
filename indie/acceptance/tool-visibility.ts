import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import type { Diagram } from "../diagram/model.ts";
import {
  architectureToolSearch,
  claudeArchitectureToolSearch,
} from "../lead/extensions/tool-search.ts";
import { claudeDiagramTool, diagramTool } from "../diagram/extension.ts";
import {
  complete,
  completionSchema,
  fixtureHome,
  messageText,
  PiTerminal,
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
const readPrompt = "Read the runner file and report what it does.";
const codePrompt = "Discover tools from a script and check whether the diagram tool is callable.";
const diagramPrompt = "Show me the container boundaries in this repo";
const diagram: Diagram = {
  title: "Queue Monitor boundaries",
  systemId: "queue-monitor",
  view: "container",
  nodes: [
    {
      id: "queue-monitor",
      kind: "system",
      label: "Queue Monitor",
      detail: "Accepts and runs queued jobs.",
    },
    {
      id: "intake",
      kind: "container",
      label: "Intake service",
      detail: "Writes queue files from incoming requests.",
    },
    {
      id: "queue",
      kind: "container",
      label: "Queue directory",
      detail: "Stores jobs for the runner.",
    },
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
        .array(
          z.object({
            id: z.string(),
            function: z.object({ name: z.string(), arguments: z.string() }),
          }),
        )
        .optional(),
    }),
  ),
  tools: z.array(
    z.looseObject({ function: z.looseObject({ name: z.string(), parameters: z.unknown() }) }),
  ),
});

type Request = z.infer<typeof requestSchema>;

type Run = { requests: Request[]; fixtureFailure?: unknown };

function first(run: Run): Request {
  const request = run.requests[0];
  assert.ok(request, "The fixture received no first request");
  return request;
}

function calls(request: Request) {
  return request.messages
    .flatMap(({ tool_calls }) => tool_calls ?? [])
    .map(({ function: call }) => call);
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
  if (prompt === "Open a workspace chart.") {
    if (last?.role === "tool") {
      assert.match(messageText(last), /"selectedBuffer":"jobs"/u);
      return say("Chart opened.");
    }

    return call("workspace", {
      op: "put",
      id: "jobs",
      title: "Queue",
      summary: "Three jobs",
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><text x="10" y="40">3 jobs</text></svg>',
    });
  }

  if (prompt === readPrompt) {
    if (last?.role !== "tool") {
      return call("read", { path: "runner.txt" });
    }

    assert.match(messageText(last), /Read queued jobs/u);
    return say("Runner reads queued jobs.");
  }

  if (prompt === codePrompt) {
    if (last?.role === "tool") {
      assert.match(messageText(last), /diagram callable: false/u);
      return say("Script discovery verified.");
    }

    return call("codemode", {
      code: 'const matches = await searchTools("show_diagram"); console.log("diagram callable: " + matches.some(({name}) => name === "show_diagram"));',
    });
  }

  if (prompt === "Begin Morris discovery.") {
    return say("Planning loadout recorded.");
  }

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
  const [searchName, diagramName] =
    payload.model === modelIds.claude
      ? [claudeArchitectureToolSearch, claudeDiagramTool]
      : [architectureToolSearch, diagramTool];
  if (last?.role === "tool") {
    if (calls(payload).at(-1)?.name === searchName) {
      assert.ok(
        messageText(last).includes(diagramName),
        "Discovery must find the dialect's diagram tool",
      );
    } else {
      assert.match(
        messageText(last),
        /Diagram shown/u,
        "The real Studio diagram renderer must accept the graph",
      );
      return say("Diagram result verified.");
    }
  }

  return names.includes(diagramName)
    ? call(diagramName, diagram)
    : call(searchName, { query: diagramPrompt, limit: 1 });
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
    if (!run) {
      return new Response("No active trial", { status: 503 });
    }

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
    config: { lead: { tools: { web_access: false } } },
    models: Object.values(modelIds).map((id) => ({ id })),
  });
  await Promise.all([
    writeFile(
      join(context.project, "README.md"),
      "# Queue service\n\nIntake writes jobs for the runner.\n",
    ),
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

  const launch = async (
    model: keyof typeof modelIds,
    args: string[],
    initialPrompt: string,
    run: (terminal: PiTerminal) => Promise<void>,
    session?: string,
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
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        PI_TELEMETRY: "0",
        PI_SKIP_VERSION_CHECK: "1",
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      },
      model: `fixture/${modelIds[model]}`,
      session,
      args: [...args, initialPrompt],
      output,
    });
    try {
      await terminal.wait(
        () => trial.requests.length > 0,
        "The provider did not receive the first request",
      );
      await run(terminal);
    } catch (error) {
      throw new Error("Native tool visibility trial failed", {
        cause: trial.fixtureFailure ?? error,
      });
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
          ) {
            await terminal.send("\r");
          }

          await terminal.contains("Context Injections · [Latest Request]");
          await terminal.contains(`tool:${name}`);
          const selected = () =>
            terminal
              .text()
              .split("\n")
              .some((line) => line.trimStart().startsWith("→") && line.includes(`tool:${name} `));
          for (let row = 0; row < 20 && !selected(); row++) {
            await terminal.send("\x1b[B");
          }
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
    const declaration = initial.tools.find(
      ({ function: definition }) => definition.name === name,
    )?.function;
    assert(
      declaration !== undefined && declaration.parameters !== undefined,
      `Missing search parameters for ${name}`,
    );
    searches[model] = {
      model: initial.model,
      declaration,
      observedCall: call,
      contextInjectionsOpened: contextPackage !== undefined,
    };
  }

  const c4: Record<
    string,
    {
      firstRequestTools: string[];
      firstRequestDeclarationBytes: number;
      routineRequests: number;
      routineRequestBytes: number;
      diagramRequests: number;
      diagramRequestBytes: number;
      diagramChangesToolSchemas: boolean;
      calls: string[];
    }
  > = {};
  const config = context.env["STUDIO_CONFIG"];
  assert.ok(config !== undefined);
  const diagramSession = join(home, "deferred-diagram.jsonl");
  for (const exposure of ["direct", "deferred"] as const) {
    await writeJson(config, {
      lead: {
        tools: { web_access: false, ...(exposure === "direct" ? { tool_search_routes: [] } : {}) },
      },
    });
    const run = await launch(
      "gpt",
      [],
      readPrompt,
      async (terminal) => {
        await terminal.contains("Runner reads queued jobs.");
        await submit(terminal, diagramPrompt);
        await terminal.contains("Diagram result verified.");
        await terminal.contains("Intake service");
        await terminal.contains("Queue directory");
        await terminal.contains("Job runner");
        await terminal.capture(`c4-${exposure}`);
      },
      exposure === "deferred" ? diagramSession : undefined,
    );
    const initial = first(run);
    const initialNames = deliveredNames(initial);
    for (const core of ["read", "apply_patch", "shell_command", "rg", "codemode"]) {
      assert(initialNames.includes(core), `${core} must remain directly available`);
    }
    assert.equal(initialNames.includes(architectureToolSearch), exposure === "deferred");
    assert.equal(initialNames.includes("show_diagram"), exposure === "direct");
    const last = run.requests.at(-1);
    assert.ok(last);
    const expected =
      exposure === "deferred"
        ? ["read", architectureToolSearch, "show_diagram"]
        : ["read", "show_diagram"];
    assert.deepEqual(
      calls(last).map(({ name }) => name),
      expected,
    );
    assert.deepEqual(JSON.parse(calls(last).at(-1)?.arguments ?? "null"), diagram);
    const routine = run.requests.filter((request) => {
      const user = request.messages.findLast(({ role }) => role === "user");
      return user !== undefined && messageText(user) === readPrompt;
    });
    const diagramRequests = run.requests.slice(routine.length);
    const requestBytes = (requests: Request[]) =>
      requests.reduce((total, request) => total + Buffer.byteLength(JSON.stringify(request)), 0);
    c4[exposure] = {
      firstRequestTools: initialNames,
      firstRequestDeclarationBytes: Buffer.byteLength(JSON.stringify(initial.tools)),
      routineRequests: routine.length,
      routineRequestBytes: requestBytes(routine),
      diagramRequests: diagramRequests.length,
      diagramRequestBytes: requestBytes(diagramRequests),
      diagramChangesToolSchemas: diagramRequests.some(
        ({ tools }) => JSON.stringify(tools) !== JSON.stringify(initial.tools),
      ),
      calls: expected,
    };
  }

  const direct = c4["direct"];
  const deferred = c4["deferred"];
  assert.ok(direct && deferred);
  assert.deepEqual(
    deferred.firstRequestTools.toSorted(),
    [
      ...direct.firstRequestTools.filter((name) => name !== "show_diagram"),
      architectureToolSearch,
    ].sort(),
  );
  assert.equal(deferred.diagramRequests, direct.diagramRequests + 1);
  assert.equal(deferred.routineRequests, 2);
  assert.equal(deferred.routineRequests, direct.routineRequests);
  assert(deferred.routineRequestBytes < direct.routineRequestBytes);
  assert.equal(direct.diagramChangesToolSchemas, false);
  assert.equal(deferred.diagramChangesToolSchemas, true);
  assert(deferred.firstRequestDeclarationBytes < direct.firstRequestDeclarationBytes);

  const resumed = await launch(
    "gpt",
    [],
    diagramPrompt,
    (term) =>
      term.wait(
        () => (current?.requests.length ?? 0) >= 2,
        "The resumed lead did not call the already loaded diagram tool",
      ),
    diagramSession,
  );
  assert.deepEqual(
    calls(resumed.requests.at(-1) ?? first(resumed))
      .map(({ name }) => name)
      .slice(-1),
    ["show_diagram"],
  );
  assert(deliveredNames(first(resumed)).includes("show_diagram"));

  const planning = await launch("gpt", [], "/morris --markdown Tool visibility", (term) =>
    term.contains("Planning loadout recorded."),
  );
  assert(deliveredNames(first(planning)).includes("show_diagram"));
  assert(!deliveredNames(first(planning)).includes(architectureToolSearch));
  assert(!deliveredNames(first(planning)).includes("workspace"));

  const withChart = await launch("gpt", [], "Open a workspace chart.", async (term) => {
    await term.contains("Chart opened.");
    await submit(term, "/morris --markdown Chart handoff");
    await term.contains("Planning loadout recorded.");
  });
  const handoff = withChart.requests.at(-1);
  assert(handoff && deliveredNames(handoff).includes("workspace"));

  const excluded = await launch("gpt", ["--exclude-tools", "show_diagram"], readPrompt, (term) =>
    term.contains("Runner reads queued jobs."),
  );
  assert(
    !deliveredNames(first(excluded)).some(
      (name) => name === "show_diagram" || name === architectureToolSearch,
    ),
  );

  const scripted = await launch("gpt", [], codePrompt, (term) =>
    term.contains("Script discovery verified."),
  );
  assert.deepEqual(
    calls(scripted.requests.at(-1) ?? first(scripted)).map(({ name }) => name),
    ["codemode"],
  );

  await writeJson(config, { lead: { tools: { web_access: false } } });
  const claudeDiscovery = await launch("claude", [], diagramPrompt, (term) =>
    term.contains("Diagram result verified."),
  );
  const claudeNames = deliveredNames(first(claudeDiscovery));
  assert(claudeNames.includes(claudeArchitectureToolSearch));
  assert(
    !claudeNames.some(
      (name) =>
        name === architectureToolSearch || name === claudeDiagramTool || name === diagramTool,
    ),
  );
  const claudeCompleted = claudeDiscovery.requests.at(-1);
  assert.ok(claudeCompleted);
  assert.deepEqual(
    calls(claudeCompleted).map(({ name }) => name),
    [claudeArchitectureToolSearch, claudeDiagramTool],
  );
  assert(!deliveredNames(claudeCompleted).includes(diagramTool));

  await writeJson(config, { lead: { tools: { web_access: false, tool_search_routes: [] } } });
  const disabled = await launch(
    "gpt",
    [],
    readPrompt,
    (term) => term.contains("Runner reads queued jobs."),
    diagramSession,
  );
  assert(deliveredNames(first(disabled)).includes("show_diagram"));
  assert(!deliveredNames(first(disabled)).includes(architectureToolSearch));

  await writeJson(config, { lead: { tools: { web_access: false } } });
  const native = await launch(
    "gpt",
    ["-e", "builtin:tool-search", "--tools", "+tool_search"],
    readPrompt,
    (term) => term.contains("Runner reads queued jobs."),
    diagramSession,
  );
  assert(deliveredNames(first(native)).includes("tool_search"));
  assert(deliveredNames(first(native)).includes("show_diagram"));

  const externalSearch = join(scratch, "external-tool-search.ts");
  await writeFile(
    externalSearch,
    `export default function(pi) {
  pi.registerTool({
    name: "tool_search",
    label: "External search",
    description: "Search from an independent extension.",
    parameters: { type: "object", properties: {} },
    async execute() { return { content: [{ type: "text", text: "External search result" }] }; }
  });
}`,
  );
  const external = await launch("gpt", ["-e", externalSearch], readPrompt, (term) =>
    term.contains("Runner reads queued jobs."),
  );
  assert(
    first(external).tools.some(
      ({ function: tool }) =>
        tool.name === "tool_search" &&
        tool["description"] === "Search from an independent extension.",
    ),
  );
  assert(deliveredNames(first(external)).includes("show_diagram"));
  assert(!deliveredNames(first(external)).includes(architectureToolSearch));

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
