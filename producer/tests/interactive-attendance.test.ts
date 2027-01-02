import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DefaultResourceLoader,
  ExtensionRunner,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Attendance } from "@lanej/indie/execution/observation.ts";
import { retainedAssignmentInput } from "../runtime/interactive-attendance.ts";

test("the retained Pi worker admits guidance only while its attempt is Attended", async () => {
  const directory = await mkdtemp(join(tmpdir(), "producer-assignment-input-"));
  try {
    let attendance: Attendance | undefined;
    let checks = 0;
    let duringCheck = (): void => {};
    const loader = new DefaultResourceLoader({
      cwd: directory,
      agentDir: directory,
      settingsManager: SettingsManager.inMemory(),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        retainedAssignmentInput(
          () => {
            checks++;
            duringCheck();
            return Promise.resolve();
          },
          () => attendance,
        ),
      ],
    });
    await loader.reload();
    const { extensions, runtime, errors } = loader.getExtensions();
    assert.deepEqual(errors, []);
    const modelRuntime = await ModelRuntime.create({
      authPath: join(directory, "auth.json"),
      modelsPath: null,
      refreshOnCreate: false,
    });
    const runner = new ExtensionRunner(
      extensions,
      runtime,
      directory,
      SessionManager.inMemory(directory),
      new ModelRegistry(modelRuntime),
    );
    const statuses = new Map<string, string | undefined>();
    runner.setUIContext(
      {
        ...runner.getUIContext(),
        setStatus: (key, value) => {
          statuses.set(key, value);
        },
      },
      "tui",
    );
    await runner.emit({ type: "session_start", reason: "startup" });
    assert.equal(statuses.get("producer-attendance"), "○ Unattended");
    const guidance = (behavior: "steer" | "followUp") =>
      runner.emitInput("Keep the changes small.", undefined, "interactive", behavior);
    assert.equal((await guidance("steer")).action, "handled");
    assert.equal((await guidance("followUp")).action, "handled");
    assert.equal(checks, 0);
    assert.equal((await runner.emitInput("Begin the assigned task.", undefined, "extension")).action, "continue");

    attendance = "attended";
    await runner.emitBeforeProviderRequest({});
    assert.equal(statuses.get("producer-attendance"), "● Attended");
    assert.equal((await guidance("steer")).action, "continue");
    assert.equal((await guidance("followUp")).action, "continue");
    assert.equal(checks, 2);
    assert.equal((await runner.emitInput("Start a new task.", undefined, "interactive")).action, "handled");

    duringCheck = () => {
      attendance = "unattended";
    };
    assert.equal((await guidance("steer")).action, "handled");
    assert.equal(checks, 3);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
