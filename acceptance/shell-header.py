# /// script
# requires-python = ">=3.11"
# dependencies = ["pyte", "pillow"]
# ///
"""Render retained Bash tool calls in native Pi; never execute their commands."""
import argparse
from importlib import import_module
import json
import os
import re
from pathlib import Path
import subprocess
import sys
import tempfile

ui = import_module("socrates-status")
root = Path(__file__).resolve().parents[1]
colors = json.loads((root / "resources/theme.json").read_text())["colors"]
# This command and its timeout occupy 57 of the 58 content cells in the narrow pane.
full_row_command = "printf " + "x" * 34
commands = [
    'expected=729c3fa; gh pr checks 15 --repo lanej/studio --watch --fail-fast --interval 10 > /tmp/checks.log 2>&1 && test "$expected" = "$(gh pr view 15 --json headRefOid --jq .headRefOid)"; tail -15 /tmp/checks.log',
    "gh run list --limit 15 --json databaseId --jq '.[].databaseId' | tail -15 || gh run view --log",
    full_row_command,
]


def assert_style(terminal, word, token, bold=False, theme=colors):
    matches = []
    expected = theme.get(token, token).lstrip("#").lower()
    for row, line in enumerate(terminal.screen.display):
        start = 0
        while (column := line.find(word, start)) >= 0:
            cells = [terminal.screen.buffer[row][x] for x in range(column, column + len(word))]
            if all(cell.fg.lower() == expected and (not bold or cell.bold) for cell in cells):
                matches.append((row, column))
            start = column + len(word)
    assert matches, f"Missing {token} styling for {word!r}\n{terminal.text()}"


def check_heredocs(project, env, agent, output):
    theme = json.loads((root / "resources/sage-midnight.json").read_text())["colors"]
    settings_path = agent / "settings.json"
    settings = json.loads(settings_path.read_text())
    settings["theme"] = "sage-midnight"
    settings_path.write_text(json.dumps(settings))
    examples = [
        ("PY", "allow_tag", "repo:EasyPost/tagged"),
        ("EOF", "allow_file", "repo:EasyPost/filename"),
    ]
    sources = [
        f"cat >> /private/tmp/atlantis-live-wif-policy.py <<'{marker}'\n"
        f"def {name}(subject):\n    return subject == \"{subject}\"\n{marker}"
        for marker, name, subject in examples
    ]
    source = f"""
import {{SessionManager}} from '@earendil-works/pi-coding-agent';
const session=SessionManager.create({json.dumps(str(project))});
session.appendMessage({{role:'user',content:'Highlight both heredoc bodies as Python.',timestamp:Date.now()}});
const usage={{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}};
for (const [index,command] of {json.dumps(sources)}.entries()) {{
 const call={{type:'toolCall',id:`heredoc-${{index}}`,name:'bash',arguments:{{command}}}};
 session.appendMessage({{role:'assistant',content:[call],api:'openai-completions',provider:'fixture',model:'tiny',usage,stopReason:'toolUse',timestamp:Date.now()}});
 session.appendMessage({{role:'toolResult',toolCallId:call.id,toolName:call.name,content:[{{type:'text',text:'Retained example; command was not executed.'}}],isError:false,timestamp:Date.now()}});
}}
console.log(session.getSessionFile());
"""
    session = subprocess.run(["bun", "--no-env-file", "-e", source], env=env, cwd=root, text=True, capture_output=True, check=True, timeout=30).stdout.strip()
    original_palette = ui.palette
    # Match the terminal's default background when rendering its real SGR cells.
    ui.palette = json.loads((root / "resources/sage-terminal-ui.json").read_text())
    try:
        for width in (128, 60):
            terminal = ui.Terminal(project, env, output, session, mode="regular", columns=width, rows=24)
            try:
                terminal.contains("Retained example; command was not executed.")
                terminal.pump(0.5)
                for marker, name, subject in examples:
                    terminal.contains(f"def {name}(subject):")
                    terminal.contains(f'return subject == "{subject}"')
                    assert_style(terminal, name, "syntaxFunction", theme=theme)
                    assert_style(terminal, f'"{subject}"', "syntaxString", theme=theme)
                    assert marker not in [line.strip() for line in terminal.screen.display], terminal.text()
                assert_style(terminal, "return", "syntaxKeyword", theme=theme)
                compact = "".join(terminal.text().split())
                for command in sources:
                    assert "".join(command.splitlines()[0].split()) in compact, terminal.text()
                terminal.capture("shell-heredoc")
                terminal.send("\x0f")
                terminal.wait(lambda: all(marker in [line.strip() for line in terminal.screen.display]
                                         for marker, _, _ in examples), "Expanded calls lost their closing delimiters")
                expanded = "".join(terminal.text().split())
                for command in sources:
                    assert "".join(command.split()) in expanded, terminal.text()
                terminal.capture("shell-heredoc-expanded")
                terminal.send("\x0f")
                terminal.wait(lambda: all(marker not in [line.strip() for line in terminal.screen.display]
                                         for marker, _, _ in examples), "Heredoc previews did not return after collapsing")
                for _, name, _ in examples:
                    assert_style(terminal, name, "syntaxFunction", theme=theme)
            finally:
                terminal.close()
    finally:
        ui.palette = original_palette


def run(output):
    temp_parent = "/private/tmp" if sys.platform == "darwin" else None
    with tempfile.TemporaryDirectory(prefix="st-sh-", dir=temp_parent) as directory:
        home = Path(directory).resolve()
        agent = home / ".pi/agent"
        agent.mkdir(parents=True)
        project = home / "project"
        project.mkdir()
        subprocess.run(["git", "init", "--initial-branch=main", str(project)], check=True, capture_output=True, timeout=30)
        (home / "config.json").write_text("{}")
        (agent / "models.json").write_text(json.dumps({"providers": {"fixture": {"baseUrl": "http://127.0.0.1:9/v1", "api": "openai-completions", "apiKey": "fixture", "models": [{"id": "tiny"}]}}}))
        env = {**os.environ, "HOME": str(home), "PI_CODING_AGENT_DIR": str(agent), "STUDIO_CONFIG": str(home / "config.json"), "STUDIO_STATE_DIR": str(home / "state"), "TERM": "xterm-256color", "COLORTERM": "truecolor", "PI_TELEMETRY": "0", "PI_SKIP_VERSION_CHECK": "1"}
        subprocess.run([sys.executable, str(root / "scripts/configure.py"), str(root), str(agent)], env=env, check=True, stdout=subprocess.DEVNULL, timeout=30)
        source = f"""
import {{SessionManager}} from '@earendil-works/pi-coding-agent';
const session=SessionManager.create({json.dumps(str(project))});
session.appendMessage({{role:'user',content:'Inspect these retained tool headers. No commands run during this check.',timestamp:Date.now()}});
const usage={{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}};
for (const [index,command] of {json.dumps(commands)}.entries()) {{
 const call={{type:'toolCall',id:`shell-${{index}}`,name:'bash',arguments:{{command,timeout:30}}}};
 session.appendMessage({{role:'assistant',content:[call],api:'openai-completions',provider:'fixture',model:'tiny',usage,stopReason:'toolUse',timestamp:Date.now()}});
 const text=index === 2 ? Array.from({{length:7}}, (_, i) => 'Retained line ' + (i + 1)).join('\\n') : 'Retained fixture output; command was not executed.';
 session.appendMessage({{role:'toolResult',toolCallId:call.id,toolName:call.name,content:[{{type:'text',text}}],isError:false,durationMs:index === 0 ? 249 : 1250,timestamp:Date.now()}});
}}
console.log(session.getSessionFile());
"""
        session = subprocess.run(["bun", "--no-env-file", "-e", source], env=env, cwd=root, text=True, capture_output=True, check=True, timeout=30).stdout.strip()
        for width in (128, 60):
            terminal = ui.Terminal(project, env, output, session, mode="regular", columns=width, rows=44)
            try:
                terminal.contains("Retained fixture output; command was not executed.")
                terminal.contains("timeout 30s")
                terminal.contains("1.3s")
                terminal.contains("tokens")
                assert "Took " not in terminal.text() and "0.2s" not in terminal.text(), terminal.text()
                assert_style(terminal, "≈", "#b1b1b1")
                heading = f"$ {full_row_command} (timeout 30s)"
                terminal.contains(heading)
                terminal.contains("Retained line 7")
                terminal.pump(0.5)
                def check_metadata(folded):
                    physical = terminal.screen.display
                    lines = [line.strip() for line in physical]
                    headings = [i for i, line in enumerate(lines) if line.endswith("30s)")]
                    assert len(headings) == len(commands), terminal.text()
                    assert lines[headings[-1]] == heading, terminal.text()
                    for index, row in enumerate(headings):
                        metrics, first_result = lines[row + 1:row + 3]
                        # Studio's native tool card has one padding cell at either end.
                        assert len(physical[row + 1].rstrip()) == width - 1, physical[row + 1]
                        if index == 0 and width == 128:
                            first_result, metrics = re.split(r" {2,}(?=≈)", metrics)
                        fields = metrics.split(" · ")
                        tokens = [field for field in fields if re.fullmatch(r"≈\d+ tokens", field)]
                        assert len(tokens) == 1, metrics
                        expected = tokens + (["1.3s"] if index > 0 else [])
                        if index == 2 and folded:
                            expected.append("2 more lines")
                        assert sorted(fields) == sorted(expected), metrics
                        if index == 2:
                            assert first_result == ("Retained line 3" if folded else "Retained line 1"), lines[row:row + 4]
                        else:
                            assert first_result == "Retained fixture output; command was not executed.", lines[row:row + 4]

                check_metadata(folded=True)
                # Compound command/flag colors must survive both native layouts.
                for word in ("gh", "tail"):
                    assert_style(terminal, word, "syntaxFunction", bold=True)
                for word in ("--repo", "--watch", "--fail-fast", "--interval", "--json", "--jq", "--limit", "-15", "--log"):
                    assert_style(terminal, word, "syntaxKeyword")
                terminal.capture("shell-header")
                terminal.send("\x0f")
                terminal.contains("Retained line 1")
                check_metadata(folded=False)
            finally:
                terminal.close()
        check_heredocs(project, env, agent, output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path)
    run(parser.parse_args().output)
    print("Native Pi retained Bash headers preserve full-width command wrapping and align metadata beside short output or above longer output at 128 and 60 columns. Heredoc language tags and file destinations select Python colors in Sage Midnight and preserve the expanded source; no rendered commands executed.")
