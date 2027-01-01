import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  InteractiveMode,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { z } from "zod";

const [id, sessionDir, provider, modelId] = z
  .tuple([z.uuid(), z.string(), z.string(), z.string()])
  .parse(process.argv.slice(2));
const cwd = process.cwd();
const agentDir = getAgentDir();
const sessionManager = SessionManager.create(cwd, sessionDir, { id });
const runtime = await createAgentSessionRuntime(
  async ({ sessionManager: target }) => {
    assert.equal(target, sessionManager, "The fixture session cannot change");
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      settingsManager: SettingsManager.inMemory({
        quietStartup: true,
        doubleEscapeAction: "tree",
        compaction: { enabled: false },
        retry: { enabled: false },
      }),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noContextFiles: true,
        noThemes: true,
        additionalThemePaths: [
          fileURLToPath(new URL("../resources/sage-midnight.json", import.meta.url)),
        ],
        disabledBuiltinExtensions: ["mcp"],
        systemPrompt: "Exercise the supplied fixture tool.",
      },
    });
    const model = services.modelRuntime.getModel(provider, modelId);
    if (!model) {
      throw new Error("Missing deterministic local model");
    }

    const created = await createAgentSessionFromServices({
      services,
      sessionManager: target,
      model,
      thinkingLevel: "off",
      noTools: "builtin",
      customTools: [
        {
          name: "assignment_probe",
          label: "Assignment probe",
          description: "Emit a fixture receipt during this turn",
          parameters: Type.Object({}),
          execute: () =>
            Promise.resolve({
              content: [{ type: "text", text: "Native fixture tool ran." }],
              details: {},
            }),
        },
      ],
    });
    return { ...created, services, diagnostics: [] };
  },
  { cwd, agentDir, sessionManager },
);
const mode = new InteractiveMode(runtime, {
  assignmentInput: true,
  programResumeToken: "studio-assignment-fixture",
  initialMessage: "Begin the assigned turn.",
  initialThemeSetting: "sage-midnight",
});
assert.equal(mode.assignmentInputEnabled, true, "Pi input policy is missing");
assert.equal(
  Reflect.get(mode, "programResume"),
  undefined,
  "An assigned worker must not advertise terminal resume",
);
await mode.run();
