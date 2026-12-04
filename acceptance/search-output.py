# /// script
# requires-python = ">=3.11"
# dependencies = ["pyte==0.8.2", "pillow", "fonttools==4.68.0", "brotli==1.2.1"]
# ///
"""Check mixed shell/search output through Studio's result hook and native TUI."""
import argparse
import hashlib
from importlib import import_module
import json
import os
from pathlib import Path
import shlex
import subprocess
import tempfile


ui = import_module("socrates-status")
evidence = import_module("markdown-theme")
ROOT = Path(__file__).resolve().parents[1]
THEME = ROOT / "resources/sage-midnight.json"
THEME_DATA = json.loads(THEME.read_text())
COLORS = {**THEME_DATA["colors"], "searchPath": THEME_DATA["vars"]["searchPath"]}
COMMAND = (
    "bd version; dolt version; zellij --version; worktree --version; "
    "git status --short; ls -ld .aot; "
    "rg -n 'STUDIO_NATIVE_BD|BD_VERSION|beads-service' .github/workflows "
    "acceptance/beads-http-fixture.ts acceptance/beads-fixture.ts | head -50"
)
INSTALL = '          python3 "$RUNNER_TEMP/dotfiles/tools/beads/beads-service.py" install --no-start'
MANIFEST = '          manifest="$HOME/.local/share/beads-service/runtime.json"'
OUTPUT_LINES = [
    "bd version 1.3.4",
    "dolt version 1.81.10",
    "zellij 0.46.0",
    "worktree 0.2.0",
    "drwxr-xr-x@ 2 joshlane  staff  64 Nov 30 12:12 .aot",
    f".github/workflows/beads.yml:158:{INSTALL}",
    f".github/workflows/beads.yml:163:{MANIFEST}",
]
OUTPUT = "\n".join(OUTPUT_LINES)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def workflow_fixture():
    lines = [
        "name: Beads acceptance",
        "on: workflow_dispatch",
        "jobs:",
        "  check:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - name: Install fixture",
        "        run: |",
    ]
    lines.extend([""] * (163 - len(lines)))
    lines[157], lines[162] = INSTALL, MANIFEST
    return "\n".join(lines) + "\n"


def seed(project, agent, env):
    """Pass retained output through the real hook; no displayed command executes."""
    source = """
import assert from 'node:assert/strict';
import {createAgentSessionFromServices,createAgentSessionServices,SessionManager,SettingsManager}
  from '@earendil-works/pi-coding-agent';
import {registerSearchRendering} from './model-tools/search-renderer.ts';
const project=%s;
const services=await createAgentSessionServices({
  cwd:project,agentDir:%s,settingsManager:SettingsManager.inMemory(),
  resourceLoaderOptions:{noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,
    noContextFiles:true,extensionFactories:[registerSearchRendering]},
});
const manager=SessionManager.create(project);
const {session}=await createAgentSessionFromServices({services,sessionManager:manager});
try {
  await session.bindExtensions({mode:'rpc'});
  const args={command:%s,timeout:3};
  const content=[{type:'text',text:%s}];
  const amended=await session.extensionRunner.emitToolResult({type:'tool_result',toolCallId:'mixed-search',
    toolName:'bash',input:args,content,details:{},isError:false});
  assert.deepEqual(amended?.content??content,content,'Syntax decoration must preserve tool stdout');
  const annotations=amended?.details?.studioSearchSyntax;
  assert.equal(annotations?.length,2,'Both reported workflow lines must receive source-backed context');
  assert.deepEqual(annotations.map(({row,source,language})=>({row,source,language})),
    [{row:5,source:%s,language:'bash'},{row:6,source:%s,language:'bash'}]);
  manager.appendMessage({role:'user',content:'Review the retained discovery output.',timestamp:Date.now()});
  manager.appendMessage({role:'assistant',content:[{type:'toolCall',id:'mixed-search',name:'bash',arguments:args}],
    api:'openai-completions',provider:'fixture',model:'tiny',stopReason:'toolUse',timestamp:Date.now(),
    usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}});
  manager.appendMessage({role:'toolResult',toolCallId:'mixed-search',toolName:'bash',content,
    details:amended.details,isError:false,durationMs:249,timestamp:Date.now()});
  console.log(JSON.stringify({session:manager.getSessionFile(),annotations}));
} finally { session.dispose(); }
""" % tuple(json.dumps(value) for value in (str(project), str(agent), COMMAND, OUTPUT, INSTALL, MANIFEST))
    completed = subprocess.run(["bun", "--no-env-file", "-e", source], cwd=ROOT, env=env,
                               text=True, capture_output=True, timeout=30)
    if completed.returncode:
        raise AssertionError(f"Could not retain source-backed result:\n{completed.stdout}\n{completed.stderr}")
    return json.loads(completed.stdout)


def audit(terminal):
    # Flatten observed non-space cells so word wrapping does not change the
    # matching rule. Locate the entire stdout independently of the command header.
    inline_metadata = {y: line.index("≈") for y, line in enumerate(terminal.screen.display)
                       if OUTPUT_LINES[0] in line and "≈" in line}
    observed = [(character, y, x, cell)
                for y in range(terminal.screen.lines)
                for x in range(terminal.screen.columns)
                if x < inline_metadata.get(y, terminal.screen.columns)
                for cell in [terminal.screen.buffer[y][x]]
                for character in cell.data if not character.isspace()]
    observed_text = "".join(item[0] for item in observed)
    expected = "".join(OUTPUT.split())
    start = observed_text.find(expected)
    assert start >= 0, ("Output text was lost or changed", terminal.text())
    assert observed_text.find(expected, start + 1) < 0, "Output must appear exactly once"
    stdout = observed[start:start + len(expected)]
    checks = []

    def check(token, role, *, bold=None, occurrences=1):
        needle = "".join(token.split())
        offsets = []
        offset = 0
        while (offset := expected.find(needle, offset)) >= 0:
            offsets.append(offset)
            offset += len(needle)
        assert len(offsets) == occurrences, (token, occurrences, offsets)
        target = COLORS[role].lstrip("#").lower()
        for occurrence, offset in enumerate(offsets):
            cells = stdout[offset:offset + len(needle)]
            actual = [COLORS["text"].lstrip("#").lower() if cell.fg == "default" else cell.fg.lower()
                      for _, _, _, cell in cells]
            assert cells and all(color == target for color in actual), (token, occurrence, role, target, actual)
            if bold is not None:
                assert all(cell.bold == bold for _, _, _, cell in cells), (token, occurrence, bold)
            checks.append({"token": token, "occurrence": occurrence, "role": role,
                           "expected": target, "actual": actual,
                           "cells": [[y, x] for _, y, x, _ in cells], "bold": bold, "passed": True})

    check("python3", "syntaxFunction", bold=True)
    check("--no-start", "syntaxKeyword")
    check("/dotfiles/tools/beads/beads-service.py", "syntaxString")
    check("/.local/share/beads-service/runtime.json", "syntaxString")
    for line in OUTPUT_LINES[:5]:
        check(line, "toolOutput")
    check(".github/workflows/beads.yml", "searchPath", occurrences=2)
    for number in (158, 163):
        check(f":{number}:", "muted")
    return checks


def run(output, *, renderer_only=False):
    output.mkdir(parents=True, exist_ok=True)
    ui.palette = evidence.PALETTE
    launcher_name = "scripts/pi --no-extensions --extension <search-renderer adapter>" if renderer_only else "scripts/studio lead"
    manifest = {"nativePi": True, "launcher": launcher_name, "rendererOnly": renderer_only,
                "externalInference": False,
                "displayedCommandsExecuted": False, "resultHook": "ExtensionRunner.emitToolResult",
                "sourceRemovedBeforeReplay": True, "themeSha256": digest(THEME),
                "acceptanceSha256": digest(Path(__file__)), "captures": []}
    with tempfile.TemporaryDirectory(prefix="studio-search-output-") as directory:
        home = Path(directory).resolve()
        project, agent = home / "project", home / "agent"
        project.mkdir()
        agent.mkdir()
        subprocess.run(["git", "init", "--initial-branch=main", str(project)],
                       check=True, capture_output=True, timeout=30)
        workflow = project / ".github/workflows/beads.yml"
        workflow.parent.mkdir(parents=True)
        workflow.write_text(workflow_fixture())
        manifest["sourceSha256"] = digest(workflow)
        (home / "config.json").write_text("{}")
        (agent / "settings.json").write_text(json.dumps({
            "theme": "sage-midnight", "quietStartup": True, "packages": [str(ROOT)],
            "retry": {"enabled": False, "maxRetries": 0}}))
        (agent / "models.json").write_text(json.dumps({"providers": {"fixture": {
            "baseUrl": "http://127.0.0.1:9/v1", "api": "openai-completions",
            "apiKey": "fixture", "models": [{"id": "tiny"}]}}}))
        env = {**os.environ, "HOME": str(home), "PI_CODING_AGENT_DIR": str(agent),
               "STUDIO_CONFIG": str(home / "config.json"), "STUDIO_STATE_DIR": str(home / "state"),
               "PI_SKIP_VERSION_CHECK": "1", "PI_TELEMETRY": "0", "TERM": "xterm-256color",
               "COLORTERM": "truecolor", "LANG": "C.UTF-8"}
        for name in ["TERM_PROGRAM", "TERMINAL_EMULATOR", "KITTY_WINDOW_ID", "WEZTERM_PANE", "TMUX",
                     "ITERM_SESSION_ID", "WT_SESSION", "GHOSTTY_RESOURCES_DIR", "ALACRITTY_WINDOW_ID",
                     "WARP_SESSION_ID", "WARP_TERMINAL_SESSION_UUID", "NO_COLOR", "FORCE_COLOR"]:
            env.pop(name, None)
        retained = seed(project, agent, env)
        (output / "syntax-metadata.json").write_text(json.dumps(retained["annotations"], indent=2) + "\n")
        workflow.unlink()
        launcher = None
        if renderer_only:
            # The native renderer can run without Studio's lifecycle socket in
            # hosts that prohibit AF_UNIX. The default still checks full Studio.
            adapter = home / "search-renderer.ts"
            adapter.write_text("export {registerSearchRendering as default} from " +
                               json.dumps(str(ROOT / "model-tools/search-renderer.ts")) + ";\n")
            launcher = home / "pi-renderer"
            launcher.write_text("#!/bin/sh\nset -eu\nshift 2\nexec " + shlex.quote(str(ROOT / "scripts/pi")) +
                                " --no-extensions --extension " + shlex.quote(str(adapter)) + ' "$@"\n')
            launcher.chmod(0o700)
        for columns in (128, 60):
            rows = 28 if columns == 128 else 44
            terminal = ui.Terminal(project, env, output, retained["session"], mode="regular",
                                   columns=columns, rows=rows, launcher=launcher)
            try:
                terminal.contains("manifest=")
                terminal.contains("more lines")
                terminal.send("\x0f")
                terminal.contains("bd version 1.3.4")
                terminal.contains("zellij 0.46.0")
                terminal.pump(0.3)
                name = f"sage-search-output-{columns}"
                evidence.capture(terminal, output, name)
                for forbidden in ["Failed to load", "Error loading", "Cannot load", "Warning: Extension package",
                                  "Traceback", "error: Failed to listen"]:
                    assert forbidden.encode() not in terminal.raw, forbidden
                checks = audit(terminal)
                (output / f"{name}.audit.json").write_text(json.dumps(checks, indent=2) + "\n")
                manifest["captures"].append({"name": name, "columns": columns, "rows": rows,
                                             "checks": len(checks), "passed": True})
            finally:
                terminal.close()
    manifest["artifacts"] = {path.name: digest(path) for path in sorted(output.iterdir())
                              if path.is_file() and path.name != "manifest.json"}
    (output / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"PASS native Studio search output via {launcher_name}: source-backed shell colors survive retained replay at 128 and 60 columns")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, default=ROOT / ".aot/search-output")
    parser.add_argument("--renderer-only", action="store_true",
                        help="Check the production renderer in native Pi without Studio's lifecycle IPC")
    arguments = parser.parse_args()
    run(arguments.output.resolve(), renderer_only=arguments.renderer_only)
