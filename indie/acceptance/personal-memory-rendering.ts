import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  initTheme,
  SessionManager,
  SettingsManager,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { ProcessTerminal, stripTerminalSequences, TuiMainScreen } from "@earendil-works/pi-tui";
import { reviewLines, reviewNotice } from "../lead/extensions/personal-memory-rendering.ts";
import { registerPersonalMemory } from "../lead/extensions/personal-memory.ts";

export async function checkMemoryRendering(directory: string): Promise<void> {
  const agentDir = join(directory, "render-agent");
  const config = join(directory, "render.toml");
  await mkdir(agentDir);
  await writeFile(config, "[personalMemory]\nenabled = true\n");
  const previousAgent = process.env["PI_CODING_AGENT_DIR"];
  const previousConfig = process.env["STUDIO_CONFIG"];
  process.env["PI_CODING_AGENT_DIR"] = agentDir;
  process.env["STUDIO_CONFIG"] = config;
  try {
    const services = await createAgentSessionServices({
      cwd: directory,
      agentDir,
      settingsManager: SettingsManager.inMemory(),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        extensionFactories: [registerPersonalMemory],
      },
    });
    const { session } = await createAgentSessionFromServices({
      services,
      sessionManager: SessionManager.create(directory),
    });
    try {
      await session.bindExtensions({ mode: "rpc" });
      initTheme("dark", false);
      const runner = session.extensionRunner;
      const theme = runner.getUIContext().theme;
      const shared = "Use this preference for every schedule in the project. ".repeat(3);
      const lateEdit = reviewLines([
        { target: "user", removed: [shared + "12-hour"], added: [shared + "24-hour"] },
      ]);
      const compactEdit = stripTerminalSequences(reviewNotice(lateEdit, theme));
      assert.match(compactEdit, /~\s+User\s+….*12-hour → 24-hour/u);
      const expandedEdit = stripTerminalSequences(reviewNotice(lateEdit, theme, true));
      assert.ok(
        expandedEdit.includes(shared + "12-hour") && expandedEdit.includes(shared + "24-hour"),
      );
      const separate = reviewLines([
        { target: "user", removed: ["Use metric units"], added: [] },
        { target: "user", removed: [], added: ["Use imperial units"] },
        { target: "memory", removed: ["Start before lunch"], added: ["Finish after lunch"] },
      ]);
      const split = stripTerminalSequences(reviewNotice(separate, theme));
      assert.doesNotMatch(split, /→/u);
      assert.match(split, /-\s+User\s+Use metric units\n\s*\+\s+User\s+Use imperial units/u);
      assert.match(split, /Start before lunch.*\n.*Finish after lunch/u);
      const longNote = "A long note. ".repeat(10) + "\nKeep the second line.";
      const changes = reviewLines([
        { target: "user", removed: ["Original"], added: ["Temporary"] },
        { target: "user", removed: ["Temporary"], added: ["Original"] },
        { target: "memory", removed: [], added: [longNote, "Second", "Third", "Fourth"] },
        { target: "failure", removed: ["\x1b[31mOld lesson\x1b[0m"], added: [] },
      ]);
      const preview = stripTerminalSequences(reviewNotice(changes, theme));
      assert.match(preview, /… 1 more/u);
      assert.doesNotMatch(preview, /second line|Old lesson/u);
      const full = reviewNotice(changes, undefined, true);
      assert.match(full, /Keep the second line\./u);
      assert.match(full, /-\s+Failure\s+Old lesson/u);
      assert.doesNotMatch(full, /Original|Temporary/u);
      assert.equal(stripTerminalSequences(full), full);
      const ui = new (class extends TuiMainScreen {
        override requestRender(): void {} // The test renders each state synchronously.
      })(new ProcessTerminal());

      async function exercise(name: string, args: Record<string, string>, contentOnly = false) {
        const tool = session.getToolDefinition(name);
        assert.ok(tool, `${name} must be available in a persistent session`);
        assert.ok(tool.renderCall && tool.renderResult, `${name} must register both renderers`);
        const result = await tool.execute(
          name,
          args,
          undefined,
          undefined,
          runner.createToolContext(name, undefined),
        );
        const response = structuredClone(result);
        const updated = await runner.emitToolResult({
          type: "tool_result",
          toolName: name,
          toolCallId: name,
          input: args,
          ...result,
          isError: false,
        });
        assert.deepEqual(
          updated?.content ?? result.content,
          response.content,
          "The model receives the Hermes result",
        );
        const component = new ToolExecutionComponent(name, name, args, {}, tool, ui, directory);
        component.setArgsComplete();
        component.markExecutionStarted();
        component.updateResult({
          ...result,
          ...updated,
          ...(contentOnly ? { details: undefined } : {}),
          isError: updated?.isError === true,
        });
        const compact = stripTerminalSequences(component.render(96).join("\n"));
        component.setExpanded(true);
        const ansi = component.render(96).join("\n");
        const expanded = stripTerminalSequences(ansi);
        for (const view of [compact, expanded]) {
          assert.doesNotMatch(
            view,
            /"(?:target|content|query|old_text|success|entries|entry_count)"\s*:/u,
            view,
          );
        }
        assert.deepEqual(result, response, `${name} rendering changed the tool result`);
        return { ansi, expanded, compact, response };
      }

      const note = "For a bounded retry, use `backoff`.\n\n```typescript\nconst retries = 3;\n```";
      const emptyStore = await exercise("memory_search", { query: "bounded" });
      assert.match(emptyStore.expanded, /no memor|empty/iu);
      await exercise("memory_add", { target: "user", content: "Use a dark editor theme." });
      const args = { target: "user", content: note };
      const added = await exercise("memory_add", args);
      assert.doesNotMatch(
        added.compact,
        /dark editor theme/u,
        "A compact write shows only the affected note",
      );
      const payload = added.response.content.find((item) => item.type === "text");
      assert.ok(payload?.type === "text");
      assert.deepEqual(
        JSON.parse(payload.text),
        added.response.details,
        "Hermes write payload stays machine-readable",
      );
      const query = { query: "bounded", target: "user" };
      const search = await exercise("memory_search", query);
      assert.doesNotMatch(search.expanded, /scope=global|\[target=user\]/u);
      assert.match(search.expanded, /Created.*Last used/u);
      for (const view of [added, search]) {
        assert.match(view.expanded, /const retries = 3;/u);
        assert.ok(
          view.ansi.includes(`${theme.getFgAnsi("mdCode")}backoff`),
          "Inline code uses the Markdown theme",
        );
        assert.ok(
          view.ansi.includes(`${theme.getFgAnsi("syntaxKeyword")}const`),
          "Fenced code uses the language grammar",
        );
      }
      const legacySearch = await exercise("memory_search", query, true);
      assert.match(legacySearch.expanded, /const retries = 3;/u);
      const duplicate = await exercise("memory_add", args, true);
      assert.match(duplicate.compact, /already exists|unchanged/iu);
      const missing = await exercise("memory_search", { query: "missingterm" });
      assert.match(missing.expanded, /no memor|no match|0 (?:memor|match)/iu);
      const failed = await exercise("memory_remove", { target: "memory", old_text: "bounded" });
      assert.match(failed.expanded, /target ["']user["']/u);
      const replaced = await exercise("memory_replace", {
        target: "user",
        old_text: "bounded",
        content: note.replace("For a bounded retry, use", "For three retries, use"),
      });
      assert.match(replaced.expanded, /three retries/iu);
      const removed = await exercise("memory_remove", {
        target: "user",
        old_text: "three retries",
      });
      assert.match(removed.expanded, /three retries/iu);
    } finally {
      session.dispose();
    }
  } finally {
    if (previousAgent === undefined) {
      delete process.env["PI_CODING_AGENT_DIR"];
    } else {
      process.env["PI_CODING_AGENT_DIR"] = previousAgent;
    }

    if (previousConfig === undefined) {
      delete process.env["STUDIO_CONFIG"];
    } else {
      process.env["STUDIO_CONFIG"] = previousConfig;
    }
  }
}
