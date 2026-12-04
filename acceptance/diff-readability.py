# /// script
# requires-python = ">=3.11"
# dependencies = ["pyte==0.8.2", "pillow", "fonttools==4.68.0", "brotli==1.2.1"]
# ///
"""Replay real edits in native Studio and retain the observed Sage terminal cells."""
import argparse
import hashlib
from importlib import import_module
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import tempfile


ui = import_module("socrates-status")
evidence = import_module("markdown-theme")
ROOT = Path(__file__).resolve().parents[1]
THEME = ROOT / "resources/sage-midnight.json"
COLORS = json.loads(THEME.read_text())["colors"]
OLD_ASSERTIONS = '\n'.join([
    '        terminal.assert_styled_text("Approve Event export and guide", fg="accent", bold=True, lines=[0])',
    '        assert all(terminal.screen.buffer[0][x].reverse for x in range(terminal.screen.columns)), terminal.text()',
])
NEW_ASSERTIONS = '\n'.join([
    '        title = "Approve Event export and guide"',
    '        terminal.assert_styled_text(title, fg="borderAccent", bold=True, lines=[0])',
    '        start = display[0].index(title)',
    '        highlighted = [x for x in range(terminal.screen.columns) if terminal.screen.buffer[0][x].reverse]',
    '        assert highlighted == list(range(start, start + len(title))), terminal.text()',
])
PYTHON_SOURCE = 'def check_modal(terminal):\n' + '\n' * 1077 + '\n'.join([
    '    def assert_modal():',
    '        assert display[0].startswith("╭ Approve Event export and guide") and display[0].endswith("╮"), terminal.text()',
    '        assert display[-1].startswith("╰") and display[-1].endswith("╯"), terminal.text()',
    '        assert all(line.startswith("│") and line.endswith("│") for line in display[1:-1]), terminal.text()',
    '        assert "The specification and the five beads are ready for handoff review." not in terminal.text()',
    OLD_ASSERTIONS,
    '',
    '    def assert_action(label, role):',
    '        footer = range(terminal.screen.lines - 4, terminal.screen.lines - 1)',
    '        terminal.assert_styled_text(label, fg=role, bold=True, lines=footer)',
]) + '\n'
CASES = [
    {
        "name": "structural", "path": "acceptance/modal.py", "source": PYTHON_SOURCE,
        "old": OLD_ASSERTIONS, "new": NEW_ASSERTIONS,
        "reason": "Confine the title highlight to its terminal cells.",
        "views": [(210, 40), (90, 56)],
    },
    {
        "name": "split", "path": "approval.ts",
        "source": "function approve() {\n  return canPublish(previous);\n}\n",
        "old": "  return canPublish(previous);",
        "new": "  if (!isReady(current)) return false;\n  return canPublish(current);",
        "reason": "Check readiness before publishing.", "views": [(120, 28)],
    },
]


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def seed(project, agent, env, case):
    """Run the normal edit tool once, then retain its result for offline replay."""
    path = project / case["path"]
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(case["source"])
    args = {"path": case["path"], "reason": case["reason"],
            "edits": [{"oldText": case["old"], "newText": case["new"]}]}
    source = """
import assert from 'node:assert/strict';
import {createAgentSessionFromServices,createAgentSessionServices,SessionManager,SettingsManager}
  from '@earendil-works/pi-coding-agent';
import {registerCodeIntelligence} from './code-intelligence/extension.ts';
const project=%s;
const services=await createAgentSessionServices({
  cwd:project,agentDir:%s,settingsManager:SettingsManager.inMemory(),
  resourceLoaderOptions:{noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,
    noContextFiles:true,extensionFactories:[registerCodeIntelligence]},
});
const manager=SessionManager.inMemory(project);
const {session}=await createAgentSessionFromServices({services,sessionManager:manager});
try {
  await session.bindExtensions({mode:'rpc'});
  const args=%s;
  const assistant={api:'openai-completions',provider:'fixture',model:'tiny',stopReason:'toolUse',
    timestamp:Date.now(),usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
  manager.appendMessage({role:'assistant',content:[{type:'toolCall',id:'diff-readability',
    name:'edit',arguments:args}],...assistant});
  session.refreshContext();
  const tool=session.extensionRunner.createToolContext('diff-readability',undefined);
  const outcome=await tool.executeTool('edit',args);
  assert.equal(outcome.isError,false,JSON.stringify(outcome.result));
  assert.ok(outcome.result.details.diff,'The native edit must retain its numbered diff');
  const retained=SessionManager.create(project);
  retained.appendMessage({role:'user',content:'Review the edit.',timestamp:Date.now()});
  retained.appendMessage({role:'assistant',content:[outcome.toolCall],...assistant});
  retained.appendMessage({role:'toolResult',toolCallId:outcome.toolCall.id,toolName:'edit',
    content:outcome.result.content,details:outcome.result.details,
    isError:false,durationMs:1,timestamp:Date.now()});
  console.log(JSON.stringify({session:retained.getSessionFile(),details:outcome.result.details}));
} finally { session.dispose(); }
""" % tuple(json.dumps(value) for value in (str(project), str(agent), args))
    completed = subprocess.run(["bun", "--no-env-file", "-e", source], cwd=ROOT, env=env,
                               text=True, capture_output=True, timeout=30)
    if completed.returncode:
        raise AssertionError(f"Could not retain native edit:\n{completed.stdout}\n{completed.stderr}")
    return json.loads(completed.stdout)


def audit(terminal, case, columns):
    text = terminal.text()
    checks = []
    if case["name"] == "structural":
        assert not re.search(r"Before\s+│\s+After", text), text
        assert text.count('title = "Approve Event export and guide"') == 1, text
        for anchor in ["+ 1084", "- 1084", "- 1085", "+ 1088", "assert_action(label, role)"]:
            assert anchor in text, (anchor, text)
        if columns == 90:
            assert "↪" in text, text
        else:
            assert "↪" not in text, text
        checks.append({"layout": "unified", "columns": columns, "passed": True})
        title = 'title = "Approve Event export and guide"'
        y, x = next((y, line.index(title)) for y, line in enumerate(terminal.screen.display) if title in line)
        string_cells = [terminal.screen.buffer[y][column] for column in range(x + 8, x + len(title))]
        assert all(cell.fg.lower() == COLORS["syntaxString"].lstrip("#").lower() for cell in string_cells), string_cells
        checks.append({"token": '"Approve Event export and guide"', "role": "syntaxString", "passed": True})
    else:
        assert re.search(r"Before\s+│\s+After", text), text
        assert re.search(r"return canPublish\(previous\).*│.*if \(!isReady", text), text
        checks.append({"layout": "split", "columns": columns, "passed": True})
    context_bg = COLORS["toolSuccessBg"].lstrip("#").lower()
    if case["name"] == "split":
        heading, divider = next((y, line.index("│")) for y, line in enumerate(terminal.screen.display)
                                if re.search(r"Before\s+│\s+After", line))
        divider_cells = [terminal.screen.buffer[y][x] for y in range(heading, terminal.screen.lines)
                         if terminal.screen.display[y][divider] == "│"
                         for x in range(divider - 1, divider + 2)]
        assert divider_cells and all(cell.bg.lower() == context_bg for cell in divider_cells), divider_cells
        checks.append({"divider": "toolSuccessBg", "cells": len(divider_cells), "passed": True})
    changed_backgrounds = {}
    for marker, role in [("-", "toolDiffRemoved"), ("+", "toolDiffAdded")]:
        rows = [(y, match) for y, line in enumerate(terminal.screen.display)
                for match in re.finditer(rf"{re.escape(marker)} +\d+ +", line)]
        assert rows, (marker, text)
        expected_fg = COLORS[role].lstrip("#").lower()
        for y, match in rows:
            sign = terminal.screen.buffer[y][match.start()]
            assert sign.fg.lower() == expected_fg and sign.bold, (marker, sign)
            line = terminal.screen.display[y]
            start = match.end()
            end = line.find(" │ ", start)
            if end < 0:
                end = len(line)
            code = [terminal.screen.buffer[y][x] for x in range(start, end)
                    if not terminal.screen.buffer[y][x].data.isspace()]
            assert code, (marker, y, text)
            backgrounds = {cell.bg.lower() for cell in code}
            assert len(backgrounds) == 1 and context_bg not in backgrounds, (marker, backgrounds)
            changed_backgrounds.setdefault(marker, set()).update(backgrounds)
        checks.append({"marker": marker, "role": role, "rows": len(rows),
                       "backgrounds": sorted(changed_backgrounds[marker]), "passed": True})
    assert changed_backgrounds["-"] != changed_backgrounds["+"], changed_backgrounds
    return checks


def run(output, *, renderer_only=False):
    output.mkdir(parents=True, exist_ok=True)
    ui.palette = evidence.PALETTE
    launcher_name = "scripts/pi --no-extensions --extension <code-intelligence adapter>" if renderer_only else "scripts/studio lead"
    manifest = {"nativePi": True, "launcher": launcher_name, "rendererOnly": renderer_only, "externalInference": False,
                "resultSource": "ExtensionRunner.createToolContext.executeTool(edit)",
                "themeSha256": digest(THEME), "acceptanceSha256": digest(Path(__file__)), "captures": []}
    with tempfile.TemporaryDirectory(prefix="studio-diff-readability-") as directory:
        fixture_root = Path(directory).resolve()
        project, agent = fixture_root / "project", fixture_root / "agent"
        project.mkdir()
        agent.mkdir()
        subprocess.run(["git", "init", "--initial-branch=main", str(project)],
                       check=True, capture_output=True, timeout=30)
        config = fixture_root / "config/studio/config.toml"
        config.parent.mkdir(parents=True)
        config.write_text("[lsp]\nenabled = false\n")
        (agent / "settings.json").write_text(json.dumps({
            "theme": "sage-midnight", "quietStartup": True, "packages": [str(ROOT)],
            "retry": {"enabled": False, "maxRetries": 0}}))
        (agent / "models.json").write_text(json.dumps({"providers": {"fixture": {
            "baseUrl": "http://127.0.0.1:9/v1", "api": "openai-completions",
            "apiKey": "fixture", "models": [{"id": "tiny"}]}}}))
        env = {**os.environ, "PI_CODING_AGENT_DIR": str(agent),
               "XDG_CONFIG_HOME": str(fixture_root / "config"), "XDG_DATA_HOME": str(fixture_root / "data"),
               "STUDIO_CONFIG": str(config), "STUDIO_STATE_DIR": str(fixture_root / "state"),
               "PI_SKIP_VERSION_CHECK": "1", "PI_TELEMETRY": "0", "TERM": "xterm-256color",
               "COLORTERM": "truecolor", "LANG": "C.UTF-8"}
        for name in ["TERM_PROGRAM", "TERMINAL_EMULATOR", "KITTY_WINDOW_ID", "WEZTERM_PANE", "TMUX",
                     "ITERM_SESSION_ID", "WT_SESSION", "GHOSTTY_RESOURCES_DIR", "ALACRITTY_WINDOW_ID",
                     "WARP_SESSION_ID", "WARP_TERMINAL_SESSION_UUID", "NO_COLOR", "FORCE_COLOR"]:
            env.pop(name, None)
        launcher = None
        if renderer_only:
            # Keep the production renderer usable in hosts that prohibit Studio's
            # lifecycle AF_UNIX socket; normal CI still exercises the full lead.
            adapter = fixture_root / "code-intelligence.ts"
            adapter.write_text("export {registerCodeIntelligence as default} from " +
                               json.dumps(str(ROOT / "code-intelligence/extension.ts")) + ";\n")
            launcher = fixture_root / "pi-renderer"
            launcher.write_text("#!/bin/sh\nset -eu\nshift 2\nexec " + shlex.quote(str(ROOT / "scripts/pi")) +
                                " --no-extensions --extension " + shlex.quote(str(adapter)) + ' "$@"\n')
            launcher.chmod(0o700)
        for case in CASES:
            retained = seed(project, agent, env, case)
            (output / f"{case['name']}-result.json").write_text(json.dumps(retained["details"], indent=2) + "\n")
            for columns, rows in case["views"]:
                terminal = ui.Terminal(project, env, output, retained["session"], mode="regular",
                                       columns=columns, rows=rows, launcher=launcher)
                try:
                    terminal.contains("assert_action(label, role)" if case["name"] == "structural" else "canPublish(current)")
                    terminal.pump(0.3)
                    name = f"sage-diff-{case['name']}-{columns}"
                    evidence.capture(terminal, output, name)
                    for forbidden in ["Failed to load", "Error loading", "Cannot load", "Warning: Extension package",
                                      "Traceback", "error: Failed to listen"]:
                        assert forbidden.encode() not in terminal.raw, forbidden
                    checks = audit(terminal, case, columns)
                    (output / f"{name}.audit.json").write_text(json.dumps(checks, indent=2) + "\n")
                    manifest["captures"].append({"name": name, "columns": columns, "rows": rows,
                                                 "checks": len(checks), "passed": True})
                finally:
                    terminal.close()
    manifest["artifacts"] = {path.name: digest(path) for path in sorted(output.iterdir())
                              if path.is_file() and path.name != "manifest.json"}
    (output / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"PASS native edit readability via {launcher_name}: structural unified, narrow continuation and compact split layouts")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, default=ROOT / ".aot/diff-readability")
    parser.add_argument("--renderer-only", action="store_true",
                        help="Check the production renderer in native Pi without Studio's lifecycle IPC")
    arguments = parser.parse_args()
    run(arguments.output.resolve(), renderer_only=arguments.renderer_only)
