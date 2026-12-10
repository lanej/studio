import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import {
  Editor,
  ProcessTerminal,
  TuiMainScreen,
  getKeybindings,
  setKeybindings,
  stripTerminalSequences,
  parseColor,
} from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import {
  CompactionStatusIndicator,
  WorkingStatusIndicator,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/status-indicator.js";
import {
  getEditorTheme,
  initTheme,
  loadThemeFromPath,
  setThemeInstance,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { planGraphColor } from "../planning/graph-renderer.ts";
import sageUI from "../resources/sage-terminal-ui.json" with { type: "json" };

class TestTerminal extends ProcessTerminal {
  override get rows(): number {
    return 20;
  }
}

class TestTui extends TuiMainScreen {
  override requestRender(): void {}
}

function foregroundAt(row: string, label: string): string {
  const index = row.indexOf(label);
  assert.ok(index >= 0, `Missing ${label}: ${stripTerminalSequences(row)}`);
  let color: string | undefined;
  for (const sequence of row.slice(0, index).split("\x1b[")) {
    const match = /^(?:38;[^m]+|39)m/u.exec(sequence);
    if (match !== null) color = `\x1b[${match[0]}`;
  }
  assert.ok(color !== undefined, label);
  return color;
}

await test("native editors separate passive strokes from overflow labels and active status text", () => {
  const tui = new TestTui(new TestTerminal());
  const originalBindings = getKeybindings();
  const bindings = new KeybindingsManager();
  setKeybindings(bindings);
  try {
    for (const mode of ["truecolor", "256color"] as const) {
      const paths = {
        sage: "../resources/sage-midnight.json",
        dark: "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/dark.json",
      };
      for (const [name, file] of Object.entries(paths)) {
        const native = loadThemeFromPath(fileURLToPath(new URL(file, import.meta.url)), mode);
        setThemeInstance(native);
        if (name === "dark") {
          assert.equal(native.getFgAnsi("frameIdleBorder"), native.getFgAnsi("thinkingOff"));
          assert.equal(native.getFgAnsi("frameBorderText"), native.getFgAnsi("borderMuted"));
        }
        const generic = new Editor(tui, getEditorTheme());
        const custom = new CustomEditor(tui, getEditorTheme(), bindings, {
          embedWorkingStatus: true,
        });
        custom.borderColor = native.getThinkingBorderColor("off");
        custom.borderLineColor = (text) => native.fg("frameIdleBorder", text);
        for (const [editor, labelToken, strokeToken] of [
          [generic, "frameBorderText", "borderMuted"],
          [custom, "thinkingOff", "frameIdleBorder"],
        ] as const) {
          editor.setText(Array.from({ length: 15 }, (_, index) => `Line ${String(index + 1)}`).join("\n"));
          editor.render(100);
          for (let index = 0; index < 9; index++) editor.handleInput("\x1b[A");
          const rows = editor.render(100);
          const above = rows[0];
          const below = rows.at(-1);
          assert.ok(above !== undefined && below !== undefined);
          assert.equal(foregroundAt(above, "↑"), native.getFgAnsi(labelToken));
          assert.equal(foregroundAt(below, "↓"), native.getFgAnsi(labelToken));
          for (const row of [above, below]) assert.equal(foregroundAt(row, "─"), native.getFgAnsi(strokeToken));
        }
        custom.setText("Ready");
        // The documented mutable borderColor property still overrides strokes and labels.
        generic.borderColor = native.getThinkingBorderColor("high");
        const focused = generic.render(100)[0];
        assert.ok(focused !== undefined);
        for (const marker of ["─", "↑"]) assert.equal(foregroundAt(focused, marker), native.getFgAnsi("thinkingHigh"));
        const working = new WorkingStatusIndicator(tui, "Working (esc to cancel)", undefined, custom.borderColor);
        const compacting = new CompactionStatusIndicator(tui, "manual", custom.borderColor);
        try {
          for (const [indicator, label] of [
            [working, "Working"],
            [compacting, "Compacting context"],
          ] as const) {
            custom.setWorkingStatusIndicator(indicator);
            const row = custom.render(100)[0];
            assert.ok(row !== undefined);
            assert.equal(foregroundAt(row, label), native.getFgAnsi("thinkingOff"));
            assert.equal(foregroundAt(row, "esc"), native.getFgAnsi("thinkingOff"));
            assert.equal(foregroundAt(row, "─"), native.getFgAnsi("frameIdleBorder"));
          }
        } finally {
          custom.setWorkingStatusIndicator(undefined);
          working.dispose();
          compacting.dispose();
        }
        // Assigning a semantic mode color clears the optional stroke override.
        for (const color of [native.getThinkingBorderColor("high"), native.getBashModeBorderColor()]) {
          custom.borderColor = color;
          assert.equal(custom.render(100)[0], color("─".repeat(100)));
        }
        if (name === "sage") {
          const graph = planGraphColor(native);
          for (const glyph of ["●", "▸", "◂", "│"])
            assert.equal(graph(0, glyph), native.style(glyph, { fg: parseColor(sageUI.roles.border) }));
          assert.notEqual(graph(0, "▸"), native.fg("border", "▸"));
        }
      }
    }
  } finally {
    setKeybindings(originalBindings);
    initTheme("dark", false);
  }
});
