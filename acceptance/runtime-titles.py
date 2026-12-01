"""Check a runtime dashboard jump from a disposable native Zellij client."""

import os
from pathlib import Path
import re
import shutil
import sys

from zellij_pty import Terminal


def main() -> None:
    session, attempt, pane_id, row, title, capture, stage, config = sys.argv[1:]
    binary = shutil.which("zellij")
    assert binary is not None, "Install the Studio-compatible Zellij binary"
    terminal = Terminal(
        binary, os.environ.copy(), session, [binary, "attach", session],
        install_navigation=False, columns=160,
    )

    def window_title() -> bytes | None:
        titles = re.findall(rb"\x1b\]0;([^\x07\x1b]*)(?:\x07|\x1b\\)", terminal.output)
        return titles[-1] if titles else None

    try:
        terminal.until("native client attached", lambda: b"Studio Runtime" in terminal.output)
        dashboard = next(pane for pane in terminal.panes()
                         if pane["title"] == "Runtime Status" and not pane["is_plugin"])
        if config == "dotfiles":
            latest = terminal.output
            for _ in range(12):
                current = window_title() or b""
                if current == f"{session} | Runtime Status".encode():
                    break
                offset = len(terminal.output)
                if b"(y/n)" in latest and any(name in current for name in (b"copy-hop", b"command-prompt", b"pane-navigation")):
                    terminal.send(b"n")
                else:
                    terminal.prefix(b"\t")
                terminal.drain(.25)
                latest = terminal.output[offset:]
        elif window_title() != f"{session} | Runtime Status".encode():
            x = dashboard["pane_x"] + 2
            y = dashboard["pane_y"] + 1
            terminal.send(f"\x1b[<0;{x};{y}M\x1b[<0;{x};{y}m".encode())
        terminal.until("runtime dashboard focused before jump",
                       lambda: window_title() == f"{session} | Runtime Status".encode())
        terminal.send(b"r")
        link = f"studio-pane://attempt/{attempt}/".encode()
        phase = b"Reviewing" if title.startswith("Review ") else b"Running"
        terminal.until("exact attempt link and phase rendered",
                       lambda: link in terminal.output and phase in terminal.output)
        terminal.send(b"\x1b[H" + b"j" * int(row))
        if stage in ("worker", "review"):
            terminal.send(b"v")
            terminal.until("live transcript opens", lambda: b"Esc back" in terminal.output and b"Live" in terminal.output)
            if stage == "worker":
                terminal.until("worker initialized as unattended", lambda: b"Unattended" in terminal.output)
                terminal.send(b"a")
                terminal.until("attendance switched", lambda: b"Attended" in terminal.output)
                terminal.send(b"s")
                terminal.until("guidance input shown", lambda: b"Guidance" in terminal.output)
                terminal.send(b"fixture guidance: keep existing checks\r")
                terminal.until("guidance acknowledged as queued", lambda: b"Queued" in terminal.output)
            else:
                terminal.until("worker guidance accepted before review", lambda: b"Accepted by Pi" in terminal.output)
                terminal.send(b"a")
                terminal.until("attendance switched back", lambda: b"Unattended" in terminal.output)
            if capture:
                Path(capture).with_suffix(".view.ansi").write_bytes(terminal.output)
            offset = len(terminal.output)
            terminal.send(b"\x1b")
            terminal.until("dashboard restored", lambda: b"o pane" in terminal.output[offset:])
        terminal.send(b"o")
        terminal.until(f"dashboard jumped to {title}", lambda: window_title() == f"{session} | {title}".encode())
        assert any(pane["id"] == int(pane_id) and pane["is_focused"] and not pane["is_plugin"]
                   for pane in terminal.panes())
        if capture:
            Path(capture).write_bytes(terminal.output)
    except Exception:
        if capture:
            Path(capture).with_suffix(".partial.ansi").write_bytes(terminal.output)
        raise
    finally:
        terminal.close()


if __name__ == "__main__":
    main()
