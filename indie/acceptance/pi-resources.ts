import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { AgentRole, exampleConfig, ReasoningLevel } from "../config.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), "studio-resources-"));
const agent = join(temporary, ".pi/agent");
const webScenarios = z.enum(["offline", "default", "disabled", "no-extensions"]);
const webScenario = webScenarios.parse(process.env["STUDIO_TEST_WEB_ACCESS"] ?? "offline");
const webAccess = webScenario === "default";
const webReceipt = join(temporary, "web-tools.json");
const inspector = join(temporary, "inspect-web-tools.mjs");
await mkdir(agent, { recursive: true });
await writeFile(
  inspector,
  `import { writeFileSync } from "node:fs";
export default function (pi) {
  pi.on("session_start", () => {
    const tools = pi.getAllTools().filter(({ name }) => ["web_search", "fetch_content"].includes(name));
    writeFileSync(${JSON.stringify(webReceipt)}, JSON.stringify({ policy: process.env.PI_WEB_ACCESS_RETRIEVAL_ONLY, tools }));
  });
}
`,
);
await writeFile(
  join(agent, "web-search.json"),
  JSON.stringify({ provider: "exa", toolActivation: "eager", webSearch: { allowedProviders: ["exa"] } }),
);
const registry = await ModelRuntime.create({
  authPath: join(agent, "auth.json"),
  modelsPath: null,
});
for (const [role, selection] of Object.entries(exampleConfig.profile))
  assert.ok(
    registry.getModel(selection.provider, selection.model) !== undefined,
    `The global example's ${role} model is unavailable: ${selection.model}`,
  );

const workModel = {
  provider: "fixture-mantle",
  model: "work-model",
  reasoning: ReasoningLevel.Low,
};
await writeFile(
  join(temporary, "config.json"),
  JSON.stringify({
    ...(webScenario === "disabled" ? { lead: { tools: { web_access: false } } } : {}),
    profile: Object.fromEntries(Object.values(AgentRole).map((role) => [role, workModel])),
  }),
);
await writeFile(
  join(agent, "models.json"),
  JSON.stringify({
    providers: {
      [workModel.provider]: {
        baseUrl: "https://bedrock-mantle.us-east-1.api.aws/openai/v1",
        api: "openai-responses",
        apiKey: "$STUDIO_FIXTURE_NO_MANTLE_AUTH",
        models: [{ id: workModel.model }],
      },
      fixture: {
        baseUrl: "http://127.0.0.1:9/v1",
        api: "openai-completions",
        apiKey: "fixture",
        models: [{ id: "tiny" }],
      },
    },
  }),
);
const pi = spawn(
  join(root, "scripts/indie"),
  [
    "lead",
    "--",
    "--mode",
    "rpc",
    ...(webScenario === "offline" ? ["--offline"] : []),
    ...(webScenario === "no-extensions" ? ["--no-extensions"] : []),
    "--no-session",
    "--no-mcp",
    "--model",
    "fixture/tiny",
    "--extension",
    inspector,
  ],
  {
    cwd: temporary,
    detached: true,
    env: {
      ...process.env,
      HOME: temporary,
      PI_CODING_AGENT_DIR: agent,
      STUDIO_CONFIG: join(temporary, "config.json"),
      PI_OFFLINE: "",
      PI_WEB_ACCESS_RETRIEVAL_ONLY: "0",
      PI_SKIP_VERSION_CHECK: "1",
      PI_TELEMETRY: "0",
      STUDIO_FIXTURE_NO_MANTLE_AUTH: "",
    },
    stdio: ["pipe", "pipe", "pipe"],
  },
);
let errors = "";
pi.stderr.on("data", (chunk: Buffer) => {
  errors += chunk.toString();
});
const lifecycle = { closed: false };
pi.once("close", () => {
  lifecycle.closed = true;
});
const stop = (signal: NodeJS.Signals): void => {
  if (pi.pid === undefined) return;
  try {
    process.kill(-pi.pid, signal);
  } catch (cause) {
    if (!(cause instanceof Error) || !("code" in cause) || cause.code !== "ESRCH") throw cause;
  }
};
const timeout = setTimeout(() => {
  pi.stdin.end();
  stop("SIGKILL");
}, webAccess ? 120_000 : 20_000);
try {
  pi.stdin.write('{"id":"resources","type":"get_commands"}\n');
  let found = false;
  let rejectedSwitch = false;
  let checkedModel = false;
  for await (const line of createInterface({ input: pi.stdout })) {
    const envelope = z
      .looseObject({
        id: z.string().optional(),
        method: z.string().optional(),
        type: z.string().optional(),
      })
      .parse(JSON.parse(line));
    if (envelope.id === "resources") {
      const event = z
        .object({
          success: z.literal(true),
          data: z.object({ commands: z.array(z.object({ name: z.string() })) }),
        })
        .parse(envelope);
      for (const name of ["tasks", "archives", "studio-profile", "studio-status"])
        assert.ok(
          event.data.commands.some((command: { name: string }) => command.name === name),
          name,
        );
      found = true;
      pi.stdin.write('{"id":"profile","type":"prompt","message":"/studio-profile"}\n');
    }
    if (envelope.type === "extension_ui_request" && envelope.method === "notify") {
      const notice = z.object({ message: z.string(), notifyType: z.literal("error") }).parse(envelope);
      assert.match(notice.message, /Cannot apply fixture-mantle/);
      assert.match(notice.message, /current model is still active/);
      rejectedSwitch = true;
    }
    if (envelope.id === "profile") {
      z.object({ success: z.literal(true) }).parse(envelope);
      pi.stdin.write('{"id":"model","type":"get_state"}\n');
    }
    if (envelope.id === "model") {
      const state = z
        .object({
          success: z.literal(true),
          data: z.object({
            model: z.object({ provider: z.string(), id: z.string() }),
          }),
        })
        .parse(envelope);
      assert.deepEqual(state.data.model, { provider: "fixture", id: "tiny" });
      checkedModel = true;
      break;
    }
  }
  assert.ok(found, errors);
  const receipt = z
    .object({ policy: z.string(), tools: z.array(z.object({ name: z.string(), description: z.string() })) })
    .parse(JSON.parse(await readFile(webReceipt, "utf8")));
  assert.equal(receipt.policy, webAccess ? "1" : "0", `${webScenario}: Indie retrieval-only policy`);
  assert.deepEqual(
    receipt.tools.map(({ name }) => name).sort(),
    webAccess ? ["fetch_content", "web_search"] : [],
    `${webScenario}: Indie must respect lead defaults and restrictions`,
  );
  for (const tool of receipt.tools) {
    const retrievalOnly = tool.description.endsWith("Retrieval-only: no model calls.");
    assert.ok(retrievalOnly, `${tool.name} lacks retrieval-only policy`);
  }
  assert.ok(checkedModel, "Pi did not return the active model");
  assert.ok(rejectedSwitch, "Pi silently rejected the unauthenticated profile");
  assert.doesNotMatch(errors, /Failed to load|Error loading|Cannot load|Warning: Extension package/);
  console.log("Pi 1.8.0 discovered the Studio commands and kept the current model after a rejected profile switch.");
} finally {
  clearTimeout(timeout);
  if (!lifecycle.closed) {
    pi.stdin.end();
    stop("SIGTERM");
    const force = setTimeout(() => {
      stop("SIGKILL");
    }, 2_000);
    try {
      await new Promise<void>((resolve) => {
        pi.once("close", () => {
          resolve();
        });
      });
    } finally {
      clearTimeout(force);
    }
  }
  await rm(temporary, { recursive: true, force: true });
}
