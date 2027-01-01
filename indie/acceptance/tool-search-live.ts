import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import studio from "../extension.ts";
import { architectureToolSearch } from "../lead/extensions/tool-search.ts";

const provider = "openai-codex";
const modelId = "gpt-5.6-luna";
const agent = getAgentDir();
const root = await mkdtemp(join(tmpdir(), "studio-318-live-"));
try {
  const runtime = await ModelRuntime.create({
    authPath: join(agent, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const model = runtime.getModel(provider, modelId);
  if (model === undefined || !(await runtime.checkAuth(provider))) {
    throw new Error(
      `Authenticate ${provider}/${modelId} in Pi before running the live tool-search benchmark`,
    );
  }

  let failures = 0;
  for (const diagram of [false, true]) {
    for (const deferred of [false, true]) {
      const cwd = join(root, `${diagram ? "diagram" : "read"}-${deferred ? "deferred" : "direct"}`);
      await mkdir(cwd);
      await writeFile(
        join(cwd, "runner.txt"),
        "The queue runner consumes queued jobs. Verification word: MAPLE-39.\n",
      );
      const config = join(cwd, "studio.json");
      await writeFile(
        config,
        JSON.stringify({
          idleCompaction: { enabled: false },
          idleTrim: { enabled: false },
          lead: {
            tools: {
              codemode: false,
              web_access: false,
              ...(deferred ? {} : { tool_search_routes: [] }),
            },
          },
          delegation: { enabled: false },
          lsp: { enabled: false },
        }),
      );
      process.env["STUDIO_CONFIG"] = config;
      process.env["STUDIO_STATE_DIR"] = join(cwd, "state");
      let calls = 0;
      const services = await createAgentSessionServices({
        cwd,
        agentDir: cwd,
        modelRuntime: runtime,
        settingsManager: SettingsManager.inMemory({
          cacheWarming: "off",
          retry: { enabled: false },
          compaction: { enabled: false },
        }),
        resourceLoaderOptions: {
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          disabledBuiltinExtensions: ["mcp"],
          extensionFactories: [
            studio,
            (pi) => {
              pi.on("before_provider_request", (_event, ctx) => {
                if (calls >= 4) {
                  ctx.abort();
                } else {
                  calls++;
                }
              });
            },
          ],
        },
      });
      const manager = SessionManager.inMemory(cwd);
      const { session } = await createAgentSessionFromServices({
        services,
        model,
        sessionManager: manager,
      });
      try {
        session.setActiveToolsByName(["read", "show_diagram"]);
        await session.bindExtensions({ mode: "tui" });
        session.setThinkingLevel("off");
        const began = performance.now();
        await session.prompt(
          diagram
            ? "Call the architecture diagram tool to explain this synthetic system. If it is not declared, discover it by intent. Model one system named Queue Monitor with Intake and Runner containers. Then reply DONE."
            : "Use the read tool on runner.txt and return its verification word only.",
        );
        const measured = manager
          .getEntries()
          .flatMap((entry) =>
            entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
          );
        const last = measured.at(-1);
        const tools = measured.flatMap((message) =>
          message.content.flatMap((part) => (part.type === "toolCall" ? [part.name] : [])),
        );
        let expectedTools = ["read"];
        if (diagram) {
          expectedTools = deferred ? [architectureToolSearch, "show_diagram"] : ["show_diagram"];
        }

        const diagramReceipt = manager
          .getEntries()
          .some(
            (entry) =>
              entry.type === "message" &&
              entry.message.role === "toolResult" &&
              entry.message.toolName === "show_diagram" &&
              !entry.message.isError,
          );
        const accepted =
          last?.stopReason === "stop" &&
          JSON.stringify(tools) === JSON.stringify(expectedTools) &&
          (diagram
            ? diagramReceipt
            : last.content.some((part) => part.type === "text" && part.text.includes("MAPLE-39")));
        if (!accepted) {
          failures++;
        }

        const error = last?.errorMessage ?? "";
        console.log(
          JSON.stringify({
            workload: diagram ? "diagram" : "read",
            deferred,
            accepted,
            requests: calls,
            stop: last?.stopReason ?? "absent",
            httpStatus: error.match(/\b(?:400|401|403|404|429|500|502|503)\b/u)?.[0] ?? null,
            tools,
            elapsedMs: Math.round(performance.now() - began),
            usage: measured.reduce(
              (total, { usage }) => ({
                input: total.input + usage.input,
                output: total.output + usage.output,
                cacheRead: total.cacheRead + usage.cacheRead,
                cacheWrite: total.cacheWrite + usage.cacheWrite,
              }),
              { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            ),
          }),
        );
        if (last?.stopReason === "error") {
          break;
        }
      } finally {
        session.dispose();
      }
    }
  }
  if (failures > 0) {
    process.exitCode = 1;
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
// Pi's live provider can retain connections after the isolated sessions are disposed.
process.exit();
