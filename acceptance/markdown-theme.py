# /// script
# requires-python = ">=3.11"
# dependencies = ["pyte==0.8.2", "pillow", "fonttools==4.68.0", "brotli==1.2.1"]
# ///
"""Check Sage Markdown and code in the installed lead, retaining native PTY evidence."""
import argparse
import hashlib
from importlib import import_module
from io import BytesIO
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

import pyte
from fontTools.ttLib import TTFont
from PIL import Image, ImageDraw, ImageFont

ui = import_module("socrates-status")
ROOT = Path(__file__).resolve().parents[1]
FIXTURE = ROOT / "acceptance/fixtures/markdown-theme.md"
CODE_FIXTURE = ROOT / "acceptance/fixtures/coding-theme.ts.txt"
THEME = ROOT / "resources/sage-midnight.json"
SYMBOLS = ROOT / "acceptance/fixtures/symbols.woff2"
APERTURE = ROOT / "acceptance/fixtures/aperture.ttf"
PALETTE = json.loads((ROOT / "resources/sage-terminal-ui.json").read_text())
COLORS = {
    "heading": "#ACC8B7", "text": "#D7DFD9", "link": "#95B5D3",
    "destination": "#A3B1A7", "code": "#B7CB91", "list": "#E8C88B",
    "quote": "#9CAB9F", "number": "#C4B2D9", "surface": "#0D1513",
    "tableHeader": "#DDA783", "keyword": "#ACC8B7", "exit": "#DDA783",
    "function": "#8CC5CC", "type": "#B7BDE3", "true": "#95B5D3",
    "false": "#C4B2D9", "null": "#D89DAE", "comment": "#9CAB9F", "member": "#8FB9A8",
}


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def terminal_colors(mode, env):
    # Convert independent policy colors through the installed terminal's normal
    # quantizer. Actual Markdown must still select the correct semantic role.
    source = """import {foregroundAnsi,parseColor} from '@earendil-works/pi-tui';
console.log(JSON.stringify(Object.fromEntries(Object.entries(%s).map(([key,value]) =>
 [key,foregroundAnsi(parseColor(value),%s)]))));""" % (json.dumps(COLORS), json.dumps(mode))
    ansi = json.loads(subprocess.run(["bun", "--no-env-file", "-e", source], cwd=ROOT,
                                    env=env, text=True, capture_output=True, check=True).stdout)
    result = {}
    for role, escape in ansi.items():
        screen = pyte.Screen(1, 1)
        pyte.Stream(screen).feed(escape + "x")
        result[role] = screen.buffer[0][0].fg
    return result


def capture(terminal, output, name):
    """Render exactly the observed cells, including bold, italic and underline."""
    screen = terminal.screen
    output.mkdir(parents=True, exist_ok=True)
    grid = [[dict(screen.buffer[y][x]._asdict()) for x in range(screen.columns)]
            for y in range(screen.lines)]
    (output / f"{name}.grid.json").write_text(json.dumps(grid, indent=2) + "\n")
    (output / f"{name}.ansi").write_bytes(terminal.raw)
    (output / f"{name}.txt").write_text(terminal.text() + "\n")
    font_root = Path("/usr/share/fonts/truetype/dejavu")
    fonts = {}
    for bold, italic, suffix in [(False, False, ""), (True, False, "-Bold"),
                                (False, True, "-Oblique"), (True, True, "-BoldOblique")]:
        path = font_root / f"DejaVuSansMono{suffix}.ttf"
        mac_font = Path("/System/Library/Fonts/Menlo.ttc")
        if not path.is_file() and mac_font.is_file():
            fonts[bold, italic] = ImageFont.truetype(str(mac_font), 16, index=int(bold) + 2 * int(italic))
            continue
        if not path.is_file():
            raise AssertionError("Install DejaVu Sans Mono for faithful Markdown evidence")
        fonts[bold, italic] = ImageFont.truetype(str(path), 16)
    symbols = TTFont(SYMBOLS)
    symbol_codepoints = symbols.getBestCmap()
    symbols.flavor = None
    symbol_bytes = BytesIO()
    symbols.save(symbol_bytes)
    symbol_font = ImageFont.truetype(BytesIO(symbol_bytes.getvalue()), 16)
    aperture_font = ImageFont.truetype(str(APERTURE), 16)
    ansi_names = ["black", "red", "green", "brown", "blue", "magenta", "cyan", "white",
                  "brightblack", "brightred", "brightgreen", "brightbrown", "brightblue",
                  "brightmagenta", "brightcyan", "brightwhite"]

    def color(value, fallback):
        if value == "default":
            return COLORS[fallback]
        if value in ansi_names:
            return PALETTE["ansi"][ansi_names.index(value)]
        assert len(value) == 6, value
        return "#" + value

    width, height = 10, 23
    image = Image.new("RGB", (screen.columns * width, screen.lines * height), COLORS["surface"])
    draw = ImageDraw.Draw(image)
    for y, row in enumerate(grid):
        for x, cell in enumerate(row):
            foreground, background = color(cell["fg"], "text"), color(cell["bg"], "surface")
            if cell["reverse"]:
                foreground, background = background, foreground
            left, top = x * width, y * height
            draw.rectangle((left, top, left + width, top + height), fill=background)
            font = fonts[cell["bold"], cell["italics"]]
            if cell["data"] == "\U000f0104":
                font = aperture_font
            elif len(cell["data"]) == 1 and 0xE000 <= ord(cell["data"]) <= 0xF8FF:
                assert ord(cell["data"]) in symbol_codepoints, f"Missing symbol: {cell['data']!r}"
                font = symbol_font
            draw.text((left, top), cell["data"], fill=foreground, font=font)
            if cell["underscore"]:
                draw.line((left, top + 20, left + width, top + 20), fill=foreground)
            if cell["strikethrough"]:
                draw.line((left, top + 12, left + width, top + 12), fill=foreground)
    image.save(output / f"{name}.png")


def cell_checker(terminal, expected):
    checks = []

    def check(anchor, token=None, role=None, **attributes):
        token = token or anchor
        matches = [(y, line.index(anchor))
                   for y, line in enumerate(terminal.screen.display) if anchor in line]
        assert len(matches) == 1, (anchor, matches, terminal.text())
        y, anchor_x = matches[0]
        columns = [anchor_x + match.start() + offset for match in re.finditer(re.escape(token), anchor)
                   for offset, char in enumerate(token) if not char.isspace()]
        cells = [terminal.screen.buffer[y][x] for x in columns]
        expected_values = dict(attributes)
        if role:
            expected_values["fg"] = expected[role]
        actual = [{field: getattr(cell, field) for field in expected_values} for cell in cells]
        assert cells and all(values == expected_values for values in actual), (anchor, token, expected_values, actual)
        checks.append({"anchor": anchor, "token": token, "row": y, "columns": columns,
                       "expected": expected_values, "actual": actual, "passed": True})

    return checks, check


def audit(terminal, expected):
    checks, check = cell_checker(terminal, expected)
    check("Service architecture", role="heading", bold=True, bg="default")
    check("Release checklist", role="heading", bold=True, bg="default")
    check("Separate policy from mechanism.", fg="default")
    # Pi 1.8.0 exposes weight but no independent strong foreground theme slot.
    check("Decision:", fg="default", bold=True)
    check("runbook", role="link", underscore=True)
    check("https://example.com/docs", role="destination", underscore=False)
    check("retry_budget", role="code")
    check("context", italics=True)
    check("- Verify the release inputs.", "-", role="list")
    check("Implementation details may change.", role="quote", italics=True)
    check("local retries = 3", "local", role="keyword", bold=False)
    check("local retries = 3", "retries", role="text")
    check("local retries = 3", "3", role="number")
    check("return retries", "return", role="exit", bold=False)
    check("return retries", "retries", role="text", bold=False)
    check("│ Service │ Evidence │", "Service", role="tableHeader", bold=True, bg="default")
    check("│ Service │ Evidence │", "Evidence", role="tableHeader", bold=True, bg="default")
    check("│ Service │ Evidence │", "│", fg="default", bold=False, bg="default")
    check("│ API     │ Current  │", "API", fg="default", bold=False, bg="default")
    check("│ API     │ Current  │", "Current", fg="default", bold=False, bg="default")
    check("│ API     │ Current  │", "│", fg="default", bold=False, bg="default")
    for border in ["┌─────────┬──────────┐", "├─────────┼──────────┤", "└─────────┴──────────┘"]:
        check(border, fg="default", bold=False, bg="default")
    for anchor in ["Keep the runtime independent.", "Configure", "Retain", "Service", "Evidence", "API", "Current", "return retries"]:
        assert anchor in terminal.text(), anchor
    return checks


def audit_code(terminal, expected):
    checks, check = cell_checker(terminal, expected)

    def code(anchor, token=None, role=None):
        check(anchor, token, role, bold=False, italics=False, underscore=False)

    code("// The words return, throw, and raise", role="comment")
    code("type Result<T>", "type", "keyword")
    code("type Result<T>", "Result", "text")
    code("ok: true; value", "true", "true")
    code("ok: false; reason", "false", "false")
    code("reason: string | null", "string", "type")
    code("reason: string | null", "null", "null")
    code("interface Policy", "interface", "keyword")
    code("interface Policy", "Policy", "text")
    code("attempt: number", "number", "type")
    code("Promise<number>", "Promise", "type")
    code("decide(", "decide", "function")
    code("decide(", "(", "text")
    code("try { if (n < 0)", "try", "keyword")
    code("throw new Error", "throw", "exit")
    code("throw new Error", "Error", "type")
    code("catch (error)", "catch", "keyword")
    code("catch (error) { return", "return", "exit")
    code("finally { n += 0; }", "finally", "keyword")
    code("finally { n += 0; }", "0", "number")
    code("const ms = await", "await", "keyword")
    code("if (ms > 0) return", "return", "exit")
    code("`retry in", role="code")
    code("${ms}", role="text")
    code("ms`", role="code")
    code("yield", role="keyword")
    code("break", role="keyword")
    code("continue", role="keyword")
    code("return:", "return", "member")
    code("throw:", "throw", "member")
    code('"raise"', role="code")
    code('"return"', role="code")
    code("labels.throw", "throw", "text")
    code('"retry\\n"', role="code")
    # The pinned grammar has no isolated escape or interpolation-boundary scope.
    # These cells retain string/neutral roles; broad scopes cannot claim amber.
    first = next(y for y, line in enumerate(terminal.screen.display) if "// The words" in line)
    last = next(y for y, line in enumerate(terminal.screen.display) if "const note" in line)
    for y in range(first, last + 1):
        for cell in terminal.screen.buffer[y].values():
            assert cell.fg != expected["list"], (y, cell)
            assert not cell.bold and not cell.italics, (y, cell)
    return checks


def run(output):
    fixtures = [("markdown", FIXTURE.read_text(), audit, "Service architecture", "return retries"),
                ("code", "```typescript\n" + CODE_FIXTURE.read_text() + "```\n", audit_code,
                 "// The words return, throw", "const note")]
    manifest = {"nativePi": True, "launcher": "scripts/studio lead", "externalInference": False,
                "fixtureSha256": digest(FIXTURE), "codingFixtureSha256": digest(CODE_FIXTURE),
                "themeSha256": digest(THEME),
                "symbolFontSha256": digest(SYMBOLS),
                "apertureFontSha256": digest(APERTURE),
                "acceptanceSha256": digest(Path(__file__)), "captures": [],
                "terminalDefaults": {"foreground": COLORS["text"], "background": COLORS["surface"]},
                "limitations": ["Pi 1.8.0 uses body-colored bold; its theme has no independent strong foreground slot.",
                                "Highlight.js 10.7.3's TypeScript grammar has no isolated escape or interpolation-boundary scope.",
                                "Unscoped custom type names stay neutral; generic title scopes in return annotations retain native function coloring."]}
    manifest["commit"] = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT,
                                         capture_output=True, text=True, check=True).stdout.strip()
    ui.palette = PALETTE
    output.mkdir(parents=True, exist_ok=True)
    for kind, fixture, auditor, first_anchor, last_anchor in fixtures:
        for mode in ["truecolor", "256color"]:
            with tempfile.TemporaryDirectory(prefix=f"studio-{kind}-") as directory:
                home = Path(directory)
                project, agent = home / "project", home / "agent"
                project.mkdir()
                agent.mkdir()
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
                       "COLORTERM": "truecolor" if mode == "truecolor" else "", "LANG": "C.UTF-8"}
                for name in ["TERM_PROGRAM", "TERMINAL_EMULATOR", "KITTY_WINDOW_ID", "WEZTERM_PANE", "TMUX",
                             "ITERM_SESSION_ID", "WT_SESSION", "GHOSTTY_RESOURCES_DIR", "ALACRITTY_WINDOW_ID",
                             "WARP_SESSION_ID", "WARP_TERMINAL_SESSION_UUID", "NO_COLOR", "FORCE_COLOR"]:
                    env.pop(name, None)
                source = """import {SessionManager} from '@earendil-works/pi-coding-agent';
    const s=SessionManager.create(%s);
    s.appendMessage({role:'user',content:'Review the shared fixture.',timestamp:Date.now()});
    s.appendMessage({role:'assistant',content:[{type:'text',text:%s}],api:'openai-completions',provider:'fixture',model:'tiny',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now()});
    console.log(s.getSessionFile());""" % (json.dumps(str(project)), json.dumps(fixture))
                session = subprocess.run(["bun", "--no-env-file", "-e", source], cwd=ROOT, env=env,
                                         capture_output=True, text=True, check=True).stdout.strip()
                expected = terminal_colors(mode, env)
                terminal = ui.Terminal(project, env, output, session, mode="regular", columns=100, rows=44)
                try:
                    for columns in [100, 60]:
                        if terminal.screen.columns != columns:
                            terminal.resize(columns, 44)
                        terminal.contains(first_anchor)
                        terminal.contains(last_anchor)
                        terminal.pump(0.3)
                        name = f"sage-{kind}-{mode}-{columns}"
                        capture(terminal, output, name)
                        for forbidden in ["Failed to load", "Error loading", "Cannot load", "Warning: Extension package", "Traceback", "error: Failed to listen"]:
                            assert forbidden.encode() not in terminal.raw, forbidden
                        checks = auditor(terminal, expected)
                        (output / f"{name}.audit.json").write_text(json.dumps(checks, indent=2) + "\n")
                        manifest["captures"].append({"name": name, "fixture": kind, "mode": mode, "columns": columns, "rows": 44,
                                                    "checks": len(checks), "passed": True})
                finally:
                    terminal.close()
    manifest["artifacts"] = {path.name: digest(path) for path in sorted(output.iterdir()) if path.is_file() and path.name != "manifest.json"}
    (output / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print("PASS native Studio Sage Markdown and code: both terminal depths, wide/narrow frames, semantic colors and typography")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, default=ROOT / ".aot/markdown-theme")
    run(parser.parse_args().output.resolve())
