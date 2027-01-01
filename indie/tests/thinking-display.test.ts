import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AssistantMessageComponent,
  getMarkdownTheme,
  initTheme,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
  loadThemeFromPath,
  setThemeInstance,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";

type AssistantMessage = Parameters<AssistantMessageComponent["updateContent"]>[0];

function message(content: AssistantMessage["content"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    model: "fixture",
    provider: "fixture",
    stopReason: "stop",
    timestamp: 0,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

await test("expanded thinking preserves Markdown and reflows independently of the answer", () => {
  initTheme("dark", false);
  const prose = "The screenshot shows a thin slice of the terminal. ".repeat(4).trimEnd();
  const input = message([
    { type: "thinking", thinking: "**Inspecting the screenshot**" },
    { type: "thinking", thinking: prose },
    { type: "text", text: "The answer follows." },
  ]);
  const transformed: { markdown: string; width: number; streaming: boolean }[] = [];
  const component = new AssistantMessageComponent(
    undefined,
    false,
    getMarkdownTheme(),
    undefined,
    1,
    [
      (markdown, { messageType, availableWidth, isStreaming }) => {
        if (messageType === "assistant-thinking") {
          transformed.push({
            markdown,
            width: availableWidth,
            streaming: isStreaming,
          });
        }

        return markdown;
      },
    ],
  );
  component.updateContent(input, true);
  for (const width of [160, 34]) {
    const lines = component.render(width);
    const plain = lines.map(stripTerminalSequences);
    assert.deepEqual(
      plain.filter((line) => line.includes("\u{F09D1}")).map((line) => line.trim()),
      ["▾ \u{F09D1} Inspecting the screenshot"],
    );
    assert.ok(plain.some((line) => line.trim() === "▾ \u{F09D1} Inspecting the screenshot"));
    const body = plain.filter((line) => line.includes("│ ") && !line.includes("Inspecting"));
    assert.equal(
      body
        .map((line) => line.slice(line.indexOf("│") + 1).trim())
        .filter((line) => line.length > 0)
        .join(" "),
      prose,
    );
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
    if (width === 160) {
      assert.ok(body.some((line) => visibleWidth(line.trimEnd()) > 100));
    }

    assert.ok(lines.every((line) => !line.includes("\u001b[3m")));
    assert.ok(plain.some((line) => line.trim() === "The answer follows."));
  }
  component.setHideThinkingBlock(true);
  const folded = component.render(34).map(stripTerminalSequences);
  assert.ok(folded.some((line) => line.trim() === "▸ \u{F09D1}"));
  assert.ok(!folded.join("").includes("Inspecting"));
  assert.deepEqual(
    transformed,
    [154, 28].map((width) => ({
      markdown: `**Inspecting the screenshot**\n\n${prose}`,
      width,
      streaming: true,
    })),
  );
});

await test("clicking a folded run preserves neighboring runs and the user's global visibility setting", () => {
  initTheme("dark", false);
  const input = message([
    { type: "thinking", thinking: "First note." },
    { type: "text", text: "Progress." },
    { type: "thinking", thinking: "Second note." },
  ]);
  const component = new AssistantMessageComponent(input, true, getMarkdownTheme(), "Notes");
  const width = 48;
  const lines = component.render(width).map(stripTerminalSequences);
  assert.equal(lines.filter((line) => line.trim() === "▸ Notes").length, 2);
  assert.ok(!lines.join("").includes("note."));
  const row = lines.findIndex((line) => line.includes("▸ Notes"));
  assert.ok(
    component.handleMouse({
      type: "click",
      button: "left",
      x: 1,
      y: row,
      screenX: 1,
      screenY: row,
      width,
      height: lines.length,
      alt: false,
      shift: false,
      ctrl: false,
    })?.handled,
  );
  component.updateContent(input, true);
  const reopened = component.render(width).map(stripTerminalSequences).join("\n");
  assert.match(reopened, /\u{F09D1} First note\./u);
  assert.doesNotMatch(reopened, /Second note/u);
  component.setHideThinkingBlock(true);
  component.setHiddenThinkingLabel("");
  const hidden = component.render(width).map(stripTerminalSequences).join("").trim();
  assert.equal(hidden, "Progress.");
});

await test("the brain shares the first prose or heading row while narrow Markdown keeps its content", () => {
  initTheme("dark", false);
  for (const lead of ["Checking the unit switch.", "## Checking the unit switch"]) {
    const prose = "Every retained word must survive wrapping into the narrow pane.";
    const markdown = `${lead}\n\n${prose}\n\n- Preserve the list item.\n\n\`\`\`ts\nconst unit = "celsius";\n\`\`\``;
    const component = new AssistantMessageComponent(
      message([{ type: "thinking", thinking: markdown }]),
      false,
      getMarkdownTheme(),
    );
    for (const width of [120, 24]) {
      const lines = component.render(width).map(stripTerminalSequences);
      const first = lines.find((line) => line.includes("\u{F09D1}"));
      assert.ok(first !== undefined && /\u{F09D1} .*Checking/u.test(first));
      assert.ok(lines.every((line) => visibleWidth(line) <= width));
      const text = lines
        .map((line) => line.replace(/^[ ▾│\u{F09D1}]*/u, "").trim())
        .filter((line) => line.length > 0)
        .join(" ");
      assert.match(text, /Checking the unit switch/u);
      assert.ok(text.includes(prose));
      assert.match(text, /Preserve the list item\./u);
      assert.match(text, /const unit = "celsius";/u);
      assert.match(text, /\bts const unit/u);
      assert.doesNotMatch(text, /```/u);
    }
  }
});

await test("thinking metadata follows the response from streaming to completion and replay", () => {
  const sage = loadThemeFromPath(
    fileURLToPath(new URL("../resources/sage-midnight.json", import.meta.url)),
    "truecolor",
  );
  setThemeInstance(sage);
  const input = message([
    { type: "thinking", thinking: "First note." },
    { type: "text", text: "Progress." },
    { type: "thinking", thinking: "Second note." },
  ]);
  input.thinkingLevel = "medium";
  input.providerThinkingLevel = "high";
  input.usage.output = 1400;
  input.usage.reasoning = 1280;
  const component = new AssistantMessageComponent(undefined, false, getMarkdownTheme());
  const plain = (width: number) => component.render(width).map(stripTerminalSequences);
  component.updateContent(input, true);
  assert.ok(plain(80).some((line) => line.trim() === "▾ \u{F09D1} high"));
  assert.doesNotMatch(plain(80).join("\n"), /tokens/u);
  component.updateContent(input, false);
  assert.ok(
    component.render(80).join("\n").includes(sage.fg("thinkingHigh", "high · 1,280 tokens")),
  );
  for (const width of [80, 24]) {
    const lines = plain(width);
    const text = lines.join("\n");
    assert.equal(text.match(/▾ \u{F09D1} high · 1,280\s+tokens/gu)?.length, 1, text);
    assert.match(text, /First note\.[\s\S]*Progress\.[\s\S]*Second note\./u);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
  }

  delete input.providerThinkingLevel;
  const folded = new AssistantMessageComponent(input, true, getMarkdownTheme());
  const foldedLines = folded.render(80).map(stripTerminalSequences);
  assert.equal(
    foldedLines.filter((line) => line.trim() === "▸ \u{F09D1} medium · 1,280 tokens").length,
    1,
  );
  assert.doesNotMatch(foldedLines.join("\n"), /note\./u);
  assert.ok(
    folded.render(80).join("\n").includes(sage.fg("thinkingMedium", "medium · 1,280 tokens")),
  );
});
