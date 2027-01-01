"""Run the opt-in parcel workspace against the installed dotfiles Zellij plugin in an isolated PTY."""

import importlib
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path.home() / ".files"
sys.path.insert(0, str(ROOT / "scripts"))
workflow = importlib.import_module("test-zellij")
Terminal = workflow.Terminal


def main():
    with tempfile.TemporaryDirectory(prefix="zj-nav-", dir="/tmp") as directory:
        work = Path(directory).resolve()
        home, runtime, temporary = work / "home", work / "run", work / "tmp"
        for path in (home, runtime, temporary):
            path.mkdir(mode=0o700)
        env = {
            **os.environ,
            "HOME": str(home),
            "SHELL": shutil.which("zsh"),
            "TERM": "xterm-256color",
            "XDG_CONFIG_HOME": str(home / ".config"),
            "XDG_CACHE_HOME": str(work / "cache"),
            "XDG_DATA_HOME": str(work / "data"),
            "XDG_STATE_HOME": str(work / "state"),
            "XDG_RUNTIME_DIR": str(runtime),
            "ZELLIJ_SOCKET_DIR": str(runtime),
            "TMPDIR": str(temporary),
            "PATH": str(home / ".local/bin") + os.pathsep + os.environ["PATH"],
        }
        workflow.preserve_rust_homes(env)
        for key in (
            "ZELLIJ",
            "ZELLIJ_SESSION_NAME",
            "ZELLIJ_PANE_ID",
            "ZELLIJ_CONFIG_DIR",
            "ZELLIJ_CONFIG_FILE",
            "TMUX",
            "TMUX_PANE",
            "NVIM",
            "NVIM_LISTEN_ADDRESS",
            "ENV",
            "BASH_ENV",
            "TERM_PROGRAM",
        ):
            env.pop(key, None)
        subprocess.run(
            ["make", "--no-print-directory", "zellij"],
            cwd=ROOT,
            env=env,
            check=True,
            capture_output=True,
            text=True,
        )
        config = home / ".config/zellij/config.kdl"
        if config.is_symlink():
            configuration = config.read_text()
            config.unlink()
            config.write_text(configuration)
        studio_config = home / "studio.toml"
        studio_config.write_text("[integrations.zellij]\nenabled = true\n")
        env["STUDIO_CONFIG"] = str(studio_config)
        binary = shutil.which("zellij")
        indie = shutil.which("indie")
        assert binary and indie, "Install Indie and Zellij first"
        zdot = work / "zdot"
        zdot.mkdir()
        env["ZDOTDIR"] = str(zdot)
        (zdot / ".zshenv").write_text("unsetopt globalrcs\n")
        (zdot / ".zshrc").write_text("PS1=nav-test\n")
        env.pop("NO_COLOR", None)
        env.pop("GIT_PAGER", None)
        env["PI_SKIP_VERSION_CHECK"] = "1"
        env["PI_IMAGE_PROTOCOL"] = "kitty"
        name = "indie-" + work.name
        terminal = Terminal(binary, env, name, columns=270)
        try:
            terminal.grant_status_permissions()
            terminal.until("start", lambda: len(terminal.terminals()) == 1)
            terminal.drain(0.8)
            terminal.prefix(b"v")
            terminal.until("two panes", lambda: len(terminal.terminals()) == 2)
            left, right = sorted(terminal.terminals(), key=lambda p: p["pane_x"])

            def focus():
                return next(
                    (p["id"] for p in terminal.terminals() if p["is_focused"]), None
                )

            def screen():
                return terminal.action(
                    "dump-screen", "--pane-id", "terminal_" + str(left["id"])
                )

            terminal.drain(0.7)
            terminal.send(b"\x08")
            terminal.until("shell to left", lambda: focus() == left["id"])
            command = [
                indie,
                "lead",
                "--",
                "--offline",
                "--no-mcp",
                "--no-approve",
                "--tui-mode",
                "fullscreen",
                "--extension",
                str(Path(__file__).resolve().with_name("extension.ts")),
            ]
            terminal.send((shlex.join(command) + "\r").encode())
            terminal.drain(5)

            def toggle():
                for key in b"/parcel":
                    terminal.send(bytes([key]))
                terminal.send(b"\r")

            toggle()
            terminal.until("parcel", lambda: "Parcel study" in screen())

            terminal.send(b"draft")
            terminal.send(b"\x0c")
            terminal.until("internal focus", lambda: "NAV" in screen())
            assert focus() == left["id"]
            terminal.prefix(b"z")
            terminal.until(
                "fullscreen", lambda: terminal.tabs()[0]["is_fullscreen_active"]
            )
            terminal.send(b"\x0c")
            terminal.drain(0.4)
            assert focus() == left["id"] and terminal.tabs()[0]["is_fullscreen_active"]
            terminal.prefix(b"z")
            terminal.until(
                "unzoom", lambda: not terminal.tabs()[0]["is_fullscreen_active"]
            )
            terminal.send(b"\x0c")
            terminal.until("edge", lambda: focus() == right["id"])
            terminal.send(b"\x08")
            terminal.until("back", lambda: focus() == left["id"])
            terminal.send(b"\x08")
            terminal.send(b" retained")
            terminal.until("draft retained", lambda: "draft retained" in screen())
            terminal.send(b"\x15")
            toggle()
            terminal.until("hidden", lambda: "Parcel study" not in screen())
            terminal.send(b"\x0c")
            terminal.until("hidden workspace yields", lambda: focus() == right["id"])
            print(
                "Verified local focus, fullscreen containment, edge handoff, return, draft and hidden workspace."
            )
        finally:
            subprocess.run(
                [binary, "kill-session", name],
                env=env,
                capture_output=True,
                timeout=5,
                check=False,
            )
            terminal.close()


if __name__ == "__main__":
    main()
