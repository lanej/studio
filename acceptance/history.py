# /// script
# requires-python = ">=3.11"
# dependencies = ["pyte", "pillow"]
# ///
"""Exercise Studio's cross-project Pi history, fuzzy recall and authored keybindings."""
import argparse
import fcntl
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import select
import signal
import sqlite3
import struct
import subprocess
import sys
import tempfile
import termios
from threading import Thread
import time

import pyte
from PIL import Image, ImageDraw, ImageFont

parser = argparse.ArgumentParser()
parser.add_argument("--output", type=Path, default=Path(".aot/history"))
parser.add_argument("--columns", type=int, default=100)
options = parser.parse_args()
root = Path(__file__).resolve().parents[1]
output = options.output.resolve()
output.mkdir(parents=True, exist_ok=True)
columns, rows = options.columns, 28
(output / "geometry.json").write_text(json.dumps({"columns": columns, "rows": rows}))
palette = json.loads((root / "resources/sage-terminal-ui.json").read_text())

class Provider(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert request["model"] in {"history-a", "history-b"}, request["model"]
        self.server.models.append(request["model"])
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        response = {"id": "history-fixture", "object": "chat.completion.chunk", "created": 1,
                    "model": request["model"], "choices": [{"index": 0, "delta": {
                        "role": "assistant", "content": "History fixture replied."}, "finish_reason": "stop"}]}
        self.wfile.write(("data: " + json.dumps(response) + "\n\ndata: [DONE]\n\n").encode())

with tempfile.TemporaryDirectory(prefix="studio-history-native-") as directory, ThreadingHTTPServer(("127.0.0.1", 0), Provider) as provider:
    provider.models = []
    Thread(target=provider.serve_forever, daemon=True).start()
    home = Path(directory)
    agent = home / ".pi/agent"
    agent.mkdir(parents=True)
    project = home / "project"
    project.mkdir()
    probe = home / "probe.json"
    config = home / "studio.json"
    config.write_text(json.dumps({"idleCompaction": {"enabled": False}}))
    env = {"PATH": os.environ["PATH"], "HOME": str(home), "LANG": "en_US.UTF-8",
           "TERM": "xterm-256color", "COLORTERM": "truecolor", "PI_CODING_AGENT_DIR": str(agent),
           "STUDIO_CONFIG": str(config), "STUDIO_STATE_DIR": str(home / "state"),
           "STUDIO_HISTORY_PROBE": str(probe), "PI_TELEMETRY": "0", "PI_SKIP_VERSION_CHECK": "1",
           "BUN_RUNTIME_TRANSPILER_CACHE_PATH": "0"}
    for key in ("BUN_INSTALL", "BUN_INSTALL_CACHE_DIR"):
        if key in os.environ:
            env[key] = os.environ[key]
    for kind in ("CACHE", "CONFIG", "DATA", "STATE"):
        env[f"XDG_{kind}_HOME"] = str(home / f"xdg-{kind.lower()}")
    models = ["history-a", "history-b"]
    (agent / "models.json").write_text(json.dumps({"providers": {"fixture": {
        "baseUrl": f"http://127.0.0.1:{provider.server_port}/v1", "api": "openai-completions",
        "apiKey": "fixture", "models": [{"id": model} for model in models]}}}))
    subprocess.run([sys.executable, str(root / "scripts/configure.py"), str(root), str(agent)],
                   env=env, check=True, stdout=subprocess.DEVNULL)
    settings_path = agent / "settings.json"
    settings = json.loads(settings_path.read_text())
    settings.update({"theme": "sage-midnight", "enabledModels": [f"fixture/{model}" for model in models],
                     "retry": {"enabled": False}, "historyFixtureSentinel": "preserved"})
    settings_path.write_text(json.dumps(settings))
    keybindings = agent / "keybindings.json"
    def launch(cwd, *args):
        master, slave = os.openpty()
        try:
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
            process = subprocess.Popen([str(root / "scripts/studio"), "lead", "--", "--offline", "--no-mcp",
                                        "--model", "fixture/history-a", "--extension",
                                        str(root / "acceptance/history-observer.ts"), *args],
                                       env=env, cwd=cwd, stdin=slave, stdout=slave, stderr=slave, process_group=0)
        except BaseException:
            os.close(master)
            raise
        finally:
            os.close(slave)
        screen = pyte.Screen(columns, rows)
        return process, master, screen, pyte.ByteStream(screen)

    process, master, screen, stream = launch(project)
    recorded = bytearray()

    def pump(seconds=.05):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            if select.select([master], [], [], .02)[0]:
                try:
                    data = os.read(master, 65536)
                except OSError:
                    return
                if not data:
                    return
                recorded.extend(data)
                stream.feed(data)
                if b"\x1b[0c" in data:
                    os.write(master, b"\x1b[?1;2c")
                if b"\x1b[?u" in data:
                    os.write(master, b"\x1b[?0u")
                if b"\x1b]11;?" in data:
                    os.write(master, b"\x1b]11;rgb:0000/0000/0000\x1b\\")

    def state():
        try:
            return json.loads(probe.read_text())
        except (FileNotFoundError, json.JSONDecodeError):
            return {}

    def wait(predicate, description, timeout=15):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            pump()
            if predicate():
                return state()
            if process.poll() is not None:
                break
        raise AssertionError(f"{description}: {state()}\n" + "\n".join(screen.display))

    def send(data):
        before = state().get("inputs", 0)
        generation = state().get("generation")
        os.write(master, data)
        return wait(lambda: state().get("inputs", 0) > before or state().get("generation") != generation, f"input {data!r}")

    def capture(name):
        pump(.15)
        (output / f"{name}.ansi").write_bytes(recorded)
        (output / f"{name}.txt").write_text("\n".join(screen.display))
        (output / f"{name}.json").write_text(json.dumps(state(), indent=2))
        try:
            font = ImageFont.truetype("/System/Library/Fonts/Menlo.ttc", 16)
        except OSError:
            font = ImageFont.truetype("DejaVuSansMono.ttf", 16)
        width, height = 10, 21
        image = Image.new("RGB", (columns * width, rows * height), palette["roles"]["surface"])
        draw = ImageDraw.Draw(image)
        ansi = ["black", "red", "green", "brown", "blue", "magenta", "cyan", "white"]
        def color(value, fallback):
            if value == "default":
                return palette["roles"][fallback]
            if value in ansi:
                return palette["ansi"][ansi.index(value)]
            return "#" + value if len(value) == 6 else palette["roles"][fallback]
        for y in range(rows):
            for x in range(columns):
                cell = screen.buffer[y][x]
                foreground, background = color(cell.fg, "text"), color(cell.bg, "surface")
                if cell.reverse:
                    foreground, background = background, foreground
                draw.rectangle((x * width, y * height, (x + 1) * width - 1, (y + 1) * height - 1), fill=background)
                draw.text((x * width, y * height), cell.data, font=font, fill=foreground)
                if cell.underscore:
                    draw.line((x * width, y * height + 18, (x + 1) * width - 1, y * height + 18), fill=foreground)
        image.save(output / f"{name}.png")

    def submit(prompt):
        settled = state().get("settled", 0)
        data = prompt.encode()
        if "\n" in prompt:
            data = b"\x1b[200~" + data + b"\x1b[201~"
        send(data + b"\r")
        wait(lambda: state().get("settled", 0) > settled, f"settled {prompt}")
        assert state()["text"] == "", state()

    def recall(key, expected, selected):
        before = state()["cycles"]
        send(key)
        wait(lambda: state().get("text") == expected, f"history {expected!r}")
        assert state()["selected"] == selected and state()["cycles"] == before, state()

    def reload(authored):
        if authored is None:
            keybindings.unlink(missing_ok=True)
        else:
            keybindings.write_text(json.dumps(authored))
        before = keybindings.read_bytes() if keybindings.exists() else None
        generation = state()["generation"]
        offset = len(recorded)
        send(b"\x01\x0b/reload\r")
        wait(lambda: state().get("generation") != generation and state().get("reason") == "reload", "reload generation")
        # Let Pi finish its own post-session_start keybinding reload. The next
        # Ctrl-P must itself restore defaults before native editor dispatch.
        wait(lambda: b"Reloaded keybindings" in recorded[offset:], "fresh reload completion")
        return before

    def unchanged(before):
        assert (keybindings.read_bytes() if keybindings.exists() else None) == before
        assert json.loads(settings_path.read_text())["historyFixtureSentinel"] == "preserved"

    def stop():
        try:
            if process.poll() is None:
                os.write(master, b"\x01\x0b/quit\r")
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.terminate()
                    try:
                        process.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()
        finally:
            os.close(master)

    def restart(cwd, *args):
        global process, master, screen, stream
        stop()
        probe.unlink(missing_ok=True)
        process, master, screen, stream = launch(cwd, *args)
        wait(lambda: state().get("selected") == "history-a", f"native Pi startup in {cwd.name}")

    def visible(text):
        return text in "\n".join(screen.display)

    def picker_lines():
        before_composer = []
        for row in screen.display:
            if row.lstrip().startswith("──"):
                break
            before_composer.append(row)
        return before_composer

    def picker_open():
        return any(row.lstrip().startswith(("→ ", "No matching prompts", "Search up to 256 characters"))
                   for row in picker_lines())

    def picker_visible(text):
        return text in "\n".join(picker_lines())

    def composer_visible(text):
        for index, row in enumerate(screen.display):
            if row.lstrip().startswith("──"):
                return text in "\n".join(screen.display[index + 1:])
        return False

    def composer_caret(text):
        for y, row in enumerate(screen.display):
            if row.strip() != text:
                continue
            for x in range(columns):
                if screen.buffer[y][x].reverse:
                    return y, x
        return None

    try:
        initial = wait(lambda: state().get("selected") == "history-a", "native Pi startup")
        assert sorted(initial["available"]) == models and sorted(initial["scoped"]) == models, initial
        submit("History older prompt")
        submit("History newer prompt")
        for key, expected in [(b"\x10", "History newer prompt"), (b"\x10", "History older prompt"),
                              (b"\x0e", "History newer prompt"), (b"\x0e", "")]:
            recall(key, expected, "history-a")
            if expected == "History older prompt":
                capture("history-defaults")
        send(b"\x0c")
        wait(lambda: all(model in "\n".join(screen.display) for model in models), "normal two-model picker")
        capture("model-picker")
        send(b"\x1b[B\r")
        wait(lambda: state().get("selected") == "history-b", "picker selected the other available model")
        submit("Model B selected through the picker")
        assert {"history-a", "history-b"}.issubset(provider.models), provider.models
        before = reload(None)
        recall(b"\x10", "Model B selected through the picker", "history-b")
        capture("history-after-reload")
        send(b"\x01\x0b")
        recall(b"\x1b[A", "Model B selected through the picker", "history-b")
        unchanged(before)
        send(b"\x01\x0b")
        empty = {"tui.editor.historyPrevious": [], "tui.editor.historyNext": [], "app.tools.expand": "alt+o"}
        before = reload(empty)
        send(b"\x10")
        wait(lambda: state().get("selected") == "history-a", "explicit empty history permits normal Pi model cycling")
        assert state()["text"] == "" and state()["bindings"] == empty, state()
        unchanged(before)
        conflicts = {"app.model.cycleForward": "ctrl+p", "app.tools.expand": "ctrl+n", "app.session.new": "f5"}
        before = reload(conflicts)
        send(b"\x10")
        wait(lambda: state().get("selected") == "history-b", "authored Ctrl-P model claim")
        send(b"\x0e")
        assert state()["text"] == "" and state()["bindings"] == conflicts, state()
        unchanged(before)
        explicit = {"tui.editor.historyPrevious": ["ctrl+p"], "tui.editor.historyNext": [],
                    "app.model.cycleForward": ["ctrl+p"], "app.tools.expand": "alt+o"}
        for _ in range(2):
            before = reload(explicit)
            recall(b"\x10", "Model B selected through the picker", "history-b")
            assert state()["bindings"] == explicit, state()
            unchanged(before)
            capture("history-authored-precedence")
            send(b"\x01\x0b")
        before = reload(None)
        recall(b"\x10", "Model B selected through the picker", "history-b")
        assert state()["bindings"] == {"tui.editor.historyPrevious": "ctrl+p", "tui.editor.historyNext": "ctrl+n"}, state()
        unchanged(before)
        capture("history-restored-defaults")
        other_project = home / "other-project"
        other_project.mkdir()
        restart(other_project)
        send(b"Unsaved draft")
        recall(b"\x10", "Model B selected through the picker", "history-a")
        recall(b"\x10", "History newer prompt", "history-a")
        recall(b"\x0e", "Model B selected through the picker", "history-a")
        recall(b"\x0e", "Unsaved draft", "history-a")
        send(b"\x01")
        recall(b"\x10", "Model B selected through the picker", "history-a")
        send(b"\x1b[C")
        recall(b"\x0e", "Unsaved draft", "history-a")
        send(b"X")
        wait(lambda: state().get("text") == "XUnsaved draft", "Ctrl-N restores the draft at the original cursor")
        send(b"\x01\x04")
        wait(lambda: state().get("text") == "Unsaved draft", "restore the fixture draft")
        send(b"\x12")
        wait(lambda: picker_open() and composer_visible("Model B selected through the picker"),
             "picker keeps the normal prompt editor visible with the highlighted prompt")
        assert not picker_visible("Prompt history"), "picker opens directly on the matches"
        assert not picker_visible("ctrl+p/n move"), "picker leaves keyboard instructions in the guide"
        assert not picker_visible("Prompt preview"), "short prompts have no automatic preview"
        send(b"\x10")
        wait(lambda: picker_visible("→ History older prompt") and composer_visible("History older prompt"),
             "Ctrl-P wraps to the oldest result and shows it in the composer")
        assert state()["text"] == "Unsaved draft", "highlighting leaves the actual draft intact"
        send(b"\x0e")
        wait(lambda: visible("→ Model B selected through the picker"), "Ctrl-N wraps to the newest result")
        send(b"\x0e")
        wait(lambda: visible("→ History newer prompt"), "Ctrl-N moves to the next result")
        capture("global-history-browse")
        send(b"OLD")
        wait(lambda: visible("No matching prompts"), "uppercase query uses smart case")
        send(b"\x15")
        send(b"a" * 257 + b"tail")
        wait(lambda: visible("Search up to 256 characters"), "oversized query is bounded")
        assert picker_visible("tail"), "long filters scroll to the active end in the header"
        send(b"\x1b")
        wait(lambda: not picker_open() and state().get("text") == "Unsaved draft", "cancel preserves draft")
        send(b"X")
        wait(lambda: state().get("text") == "XUnsaved draft", "cancel preserves the draft cursor")

        requests_before_recall = len(provider.models)
        send(b"\x12")
        wait(lambda: picker_open(), "reopen history picker")
        send(b"^History !newer")
        wait(lambda: picker_visible("History older prompt") and not picker_visible("History newer prompt"),
             "fzf prefix and exclusion narrow shared history")
        send(b"\x15")
        wait(lambda: picker_visible("History newer prompt"), "clear the fzf filter")
        paste_start = len(recorded)
        send(b"\x1b[200~\x1b[38;5;123mhist oldpr\x1b[0m\x1b[201~")
        wait(lambda: picker_visible("History older prompt") and not picker_visible("History newer prompt"),
             "noncontiguous fuzzy match")
        match_row = next(index for index, row in enumerate(screen.display) if "→ History older prompt" in row)
        match_column = screen.display[match_row].index("History")
        assert screen.buffer[match_row][match_column].fg.lower() == palette["roles"]["match"][1:].lower()
        wait(lambda: composer_caret("History older prompt") is not None, "composer already owns the caret")
        caret = composer_caret("History older prompt")
        assert picker_visible("/ hist oldpr"), "search query appears in the picker header"
        assert b"\x1b[38;5;123m" not in recorded[paste_start:], "pasted formatting is not emitted to the terminal"
        capture("global-history-search")
        send(b"\r")
        wait(lambda: not picker_open() and state().get("text") == "History older prompt",
             "close picker with recalled prompt in the editor")
        wait(lambda: composer_caret("History older prompt") == caret, "selection keeps the caret on the same cell")
        capture("global-history-confirmed")
        send(b" edited")
        wait(lambda: state().get("text") == "History older prompt edited", "typing edits recalled prompt in place")
        assert len(provider.models) == requests_before_recall, provider.models

        send(b"\x12")
        wait(lambda: picker_open(), "open picker for an immediate confirm")
        send(b"^History\x1b[B\r")
        wait(lambda: not picker_open() and state().get("text") == "History older prompt",
             "navigation and confirmation in the same input burst apply to the current query")
        send(b"\x12")
        wait(lambda: picker_open(), "open picker for confirm before navigation")
        send(b"^History\r\x1b[B")
        wait(lambda: not picker_open() and state().get("text") == "History newer prompt",
             "navigation after a queued confirmation cannot change the accepted prompt")
        assert len(provider.models) == requests_before_recall, provider.models

        send(b"\x01\x0b")
        long_line = "Second line is preserved " + "and stays on one physical row " * 2 + "far-right marker"
        cross_project_prompt = "\n".join([
            "Other project newest prompt 🧑‍💻",
            long_line,
            *(f"Original line {index}" for index in range(3, 15)),
            "The last line",
        ])
        submit(cross_project_prompt)
        restart(project)
        unicode_search_start = len(recorded)
        send("/history 🧑\r".encode())
        match_rgb = bytes.fromhex(palette["roles"]["match"][1:])
        match_sgr = f"\x1b[38;2;{match_rgb[0]};{match_rgb[1]};{match_rgb[2]}m".encode()
        styled_grapheme = re.escape(match_sgr) + rb"(?:\x1b\[[0-9;]*m)*" + "🧑‍💻".encode()
        wait(lambda: re.search(styled_grapheme, recorded[unicode_search_start:]) is not None,
             "a partial Unicode match highlights the full grapheme in the terminal")
        send(b"\x1b")
        wait(lambda: not picker_open(), "dismiss the Unicode search")
        send(b"/history oth newest\r")
        wait(lambda: picker_open() and visible("Other project newest prompt"), "find multiline prompt")
        wait(lambda: picker_visible("Prompt preview") and picker_visible("Second line is preserved"), "multiline prompt previews automatically")
        assert not picker_visible("ctrl+j/k scroll") and not picker_visible("alt+←/→ pan"), "preview has no keyboard footer"
        assert not picker_visible("far-right marker"), "long preview line stays on one physical row"
        assert not any("│ Prompt preview" in row for row in screen.display), "long preview gets full width"
        capture("global-history-preview")

        for _ in range(3):
            send(b"\x1b[1;3C")
        wait(lambda: picker_visible("far-right marker") and picker_visible("Original line 3"), "Alt-Right reveals the end while short lines stay visible")
        capture("global-history-panned")
        for _ in range(3):
            send(b"\x1b[1;3D")
        wait(lambda: picker_visible("Second line is preserved") and not picker_visible("far-right marker"), "Alt-Left returns to start")

        for _ in range(12):
            send(b"\n")
        wait(lambda: picker_visible("Prompt preview") and picker_visible("The last line"), "Ctrl-J scrolls original lines")
        for _ in range(12):
            send(b"\x0b")
        wait(lambda: picker_visible("Second line is preserved") and not picker_visible("The last line"), "Ctrl-K scrolls back")

        previous_columns = columns
        columns = 160
        screen.resize(rows, columns)
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
        os.killpg(process.pid, signal.SIGWINCH)
        wait(lambda: picker_visible("─ Prompt preview") and picker_visible(long_line), "live resize fits the entire line in the bottom preview")
        capture("global-history-wide")
        columns = previous_columns
        screen.resize(rows, columns)
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
        os.killpg(process.pid, signal.SIGWINCH)
        wait(lambda: picker_visible("─ Prompt preview") and picker_visible("Second line is preserved")
             and not picker_visible("far-right marker"), "live shrink keeps the preview below with pan available")
        send(b"\x1f")
        wait(lambda: not picker_visible("Prompt preview"), "legacy Ctrl-/ hides the preview")
        send(b"\x1b")
        wait(lambda: not picker_open() and state().get("text") == "",
             "closing the picker restores the empty composer")
        recall(b"\x10", cross_project_prompt, "history-a")
        recall(b"\x0e", "", "history-a")
        send(b"/history his oldpr\r")
        wait(lambda: picker_open() and visible("History older prompt"), "search from slash command")
        send(b"\r")
        wait(lambda: state().get("text") == "History older prompt", "slash command recalls into editor")

        before = reload({"tui.select.confirm": "ctrl+j"})
        send(b"/history oth newest\r")
        wait(lambda: picker_visible("Prompt preview"), "automatic preview with authored confirm key")
        send(b"\n")
        wait(lambda: not picker_open() and state().get("text") == cross_project_prompt,
             "authored Ctrl-J confirms instead of scrolling the preview")
        unchanged(before)
        send(b"\x03")
        wait(lambda: state().get("text") == "", "clear recalled multiline prompt")

        before = reload({"tui.editor.deleteWordBackward": "ctrl+r"})
        send(b"Retain only")
        send(b"\x12")
        assert state()["text"] == "Retain " and not picker_open(), state()
        unchanged(before)

        keybindings.unlink(missing_ok=True)
        env["STUDIO_HISTORY_SHORTCUT_FIXTURE"] = "1"
        restart(other_project)
        send(b"\x12")
        wait(lambda: state().get("text") == "Extension shortcut handled", "extension retains Ctrl+R")
        env.pop("STUDIO_HISTORY_SHORTCUT_FIXTURE")
        restart(other_project, "--no-session")
        submit("Private session prompt")
        recall(b"\x10", "Private session prompt", "history-a")
        with sqlite3.connect(agent / "studio-prompt-history.sqlite") as database:
            prompts = [row[0] for row in database.execute("SELECT prompt FROM prompts ORDER BY id DESC")]
        assert prompts == [cross_project_prompt, "Model B selected through the picker",
                           "History newer prompt", "History older prompt"], prompts
        (output / "result.json").write_text(json.dumps({"passed": True, "modelsRequested": provider.models,
                                                        "available": initial["available"], "reloads": 8,
                                                        "globalHistory": True}, indent=2))
        print("Native Pi history passed across projects and restarts, including fuzzy recall, draft restoration, private sessions and authored bindings")
    finally:
        (output / "transcript.ansi").write_bytes(recorded)
        stop()
        provider.shutdown()
