import contextlib
import json
import os
from pathlib import Path
import selectors
import sqlite3
import stat
import subprocess
import threading
from tempfile import TemporaryDirectory
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

temporary = TemporaryDirectory(prefix="studio-personal-memory-")
root = Path(temporary.name)
agent = root / "agent"
agent.mkdir()
studio = Path(__file__).resolve().parents[1] / "scripts/studio"
config = root / "studio.toml"
personal = "ORCHIDPERSONAL"
project = "COBALTPROJECT"
updated = "INDIGOPERSONAL"
private = "JASPERPRIVATE"
oneoff = "COPPERTASK"
env = {k: os.environ[k] for k in ("PATH", "LANG", "TMPDIR") if k in os.environ}
env.update(
    PI_CODING_AGENT_DIR=str(agent),
    PI_TELEMETRY="0",
    PI_SKIP_VERSION_CHECK="1",
    STUDIO_CONFIG=str(config),
    XDG_CONFIG_HOME=str(root / "config"),
    XDG_STATE_HOME=str(root / "state"),
    GIT_CONFIG_GLOBAL="/dev/null",
    GIT_CONFIG_NOSYSTEM="1",
)
requests = []
first = root / "first"
second = root / "second"
for directory in (first, second):
    directory.mkdir()


class Model(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        msgs = req["messages"]
        system = " ".join(
            str(m["content"]) for m in msgs if m["role"] in ("developer", "system")
        )
        raw_user = [m["content"] for m in msgs if m["role"] == "user"][-1]
        user = (
            raw_user
            if isinstance(raw_user, str)
            else " ".join(piece.get("text", "") for piece in raw_user)
        )
        whole = json.dumps(msgs)
        direct = any(
            x in system
            for x in (
                "extract durable memories",
                "user just corrected",
                "session is about to",
            )
        )
        content, tool, tool_finished = (
            "Fixture acknowledged. ASSISTANTMARKER",
            None,
            msgs[-1]["role"] in ("tool", "function"),
        )
        if direct:
            ops = []
            if "user just corrected" in system and updated in user:
                ops = [
                    dict(
                        action="replace",
                        target="user",
                        old_text=personal,
                        content=updated + " is the preferred workflow",
                    )
                ]
            elif private in user:
                ops = [
                    dict(
                        action="add",
                        target="user",
                        content=private + " is a personal preference",
                    )
                ]
            elif personal in user and project in user:
                ops = [
                    dict(
                        action="add",
                        target="user",
                        content=personal + " is a personal preference",
                    ),
                    dict(
                        action="add",
                        target="project",
                        content=project + " is a repository convention",
                    ),
                    dict(
                        action="add",
                        target="memory",
                        content="GENERICREJECT is a generic note",
                    ),
                ]
            content = json.dumps(dict(operations=ops))
        elif not tool_finished and "Probe project write" in user:
            tool = (
                "memory_add",
                {"target": "project", "content": "MANUALPROJECT should be rejected"},
            )
        elif not tool_finished and "Probe recall" in user:
            token = user.split("Probe recall ", 1)[-1].split()[0].strip(".")
            tool = ("memory_search", {"query": token})
        elif not tool_finished and "Probe forget" in user:
            tool = ("memory_remove", {"old_text": updated, "target": "user"})
        elif not tool_finished and "Probe history" in user:
            tool = ("session_search", {"query": project})
        requests.append(
            {
                "case": self.server.case,
                "direct": direct,
                "url": self.path,
                "stream": req.get("stream", False),
                "message_count": len(msgs),
                "tool": tool[0] if tool else None,
                "tool_result": str(msgs[-1].get("content")) if tool_finished else None,
                "has_memory_policy": "memory-policy" in system,
                "available_tools": [
                    x["function"]["name"] for x in req.get("tools", [])
                ],
                "tokens_in_payload": [
                    v
                    for v in (
                        personal,
                        project,
                        updated,
                        private,
                        oneoff,
                        "OLDWINDOWMARKER",
                        "ASSISTANTMARKER",
                    )
                    if v in whole
                ],
                "payload_characters": len(whole),
            }
        )
        message = dict(role="assistant", content=content)
        delta = dict(role="assistant", content=content)
        if tool:
            name, args = tool
            call = dict(
                id="call_fixture",
                type="function",
                function=dict(name=name, arguments=json.dumps(args)),
            )
            message = dict(role="assistant", content=None, tool_calls=[call])
            delta = dict(role="assistant", tool_calls=[dict(index=0, **call)])
        reason = "tool_calls" if tool else "stop"
        base = dict(id="chatcmpl-fixture", created=0, model="tiny")
        usage = dict(prompt_tokens=10, completion_tokens=5, total_tokens=15)
        report_usage = not (direct and self.server.case == "unreported")
        if req.get("stream"):
            packets = [
                dict(
                    **base,
                    object="chat.completion.chunk",
                    choices=[dict(index=0, delta=delta, finish_reason=None)],
                ),
                dict(
                    **base,
                    object="chat.completion.chunk",
                    choices=[dict(index=0, delta={}, finish_reason=reason)],
                ),
            ]
            if report_usage:
                packets.append(
                    dict(
                        **base, object="chat.completion.chunk", choices=[], usage=usage
                    )
                )
            data = (
                "".join("data: " + json.dumps(p) + "\n\n" for p in packets)
                + "data: [DONE]\n\n"
            )
            mime = "text/event-stream"
        else:
            data = json.dumps(
                dict(
                    **base,
                    object="chat.completion",
                    choices=[dict(index=0, message=message, finish_reason=reason)],
                    **({"usage": usage} if report_usage else {}),
                )
            )
            mime = "application/json"
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data.encode())))
        self.end_headers()
        self.wfile.write(data.encode())


server = ThreadingHTTPServer(("127.0.0.1", 0), Model)
threading.Thread(target=server.serve_forever, daemon=True).start()
(agent / "models.json").write_text(
    json.dumps(
        {
            "providers": {
                "fixture": {
                    "baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
                    "api": "openai-completions",
                    "apiKey": "fixture",
                    "models": [{"id": "tiny"}],
                },
                "other": {
                    "baseUrl": f"http://127.0.0.1:{server.server_port}/unexpected/v1",
                    "api": "openai-completions",
                    "apiKey": "fixture",
                    "models": [{"id": "tiny"}],
                },
            }
        }
    )
)
(agent / "hermes-memory-config.json").write_text(
    json.dumps(
        dict(
            skillsEnabled=False,
            standingInstructionsEnabled=False,
            nudgeInterval=1,
            nudgeToolCalls=100,
            reviewRecentMessages=2,
            flushRecentMessages=2,
            flushOnCompact=False,
            flushOnShutdown=False,
            autoConsolidate=False,
            reviewTransport="direct",
            llmModelOverride="other/tiny",
            llmFallbackModels=["other/tiny"],
        )
    )
)


def run(
    case,
    cwd,
    prompts=(),
    private_mode=False,
    enabled=True,
    task_bound=False,
    expected_note=None,
    expected_unreported=None,
    inspect_memory=False,
):
    server.case = case
    config.write_text("[personalMemory]\nenabled = " + str(enabled).lower() + "\n")
    args = [
        studio,
        "lead",
        "--",
        "--mode",
        "rpc",
        "--offline",
        "--no-mcp",
        "--model",
        "fixture/tiny",
    ]
    if private_mode:
        args += ["--no-session"]
    with (root / f"{case}.stderr").open("w") as errors:
        session_env = {**env, "STUDIO_ATTEMPT": "memory-fixture"} if task_bound else env
        p = subprocess.Popen(
            args,
            cwd=cwd,
            env=session_env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=errors,
            bufsize=0,
            start_new_session=True,
        )
        sel = selectors.DefaultSelector()
        sel.register(p.stdout, selectors.EVENT_READ)
        events = []
        buffer = b""

        def send(data):
            p.stdin.write((json.dumps(data) + "\n").encode())

        def until(predicate, seconds=15):
            nonlocal buffer
            deadline = time.monotonic() + seconds
            while time.monotonic() < deadline:
                while b"\n" in buffer:
                    line, buffer = buffer.split(b"\n", 1)
                    try:
                        event = json.loads(line)
                    except ValueError:
                        continue
                    events.append(event)
                    if predicate(event):
                        return event
                if sel.select(max(0, deadline - time.monotonic())):
                    chunk = os.read(p.stdout.fileno(), 65536)
                    if not chunk:
                        break
                    buffer += chunk
            return {}

        try:
            send(dict(id="commands", type="get_commands"))
            commands = (
                until(lambda e: e.get("id") == "commands")
                .get("data", {})
                .get("commands", [])
            )
            command_names = {command["name"] for command in commands}
            assert "studio-status" in command_names, (case, events)
            assert ("memory" in command_names) == (
                enabled and not private_mode and not task_bound
            ), (case, command_names)
            for message in prompts:
                send(dict(id="prompt", type="prompt", message=message))
                end = until(lambda e: e.get("type") == "agent_end")
                if not end:
                    raise AssertionError((case, "agent did not settle", events))
            if expected_note is not None:
                notes = agent / "studio-personal-memory" / "USER.md"
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    if notes.exists() and expected_note in notes.read_text():
                        break
                    time.sleep(0.05)
                else:
                    raise AssertionError(
                        (case, "expected note was not saved", expected_note, requests)
                    )
            if expected_unreported is not None:
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    if memory_usage()[1] >= expected_unreported:
                        break
                    time.sleep(0.05)
                else:
                    raise AssertionError(
                        (case, "unreported attempt not recorded", requests)
                    )
            if inspect_memory:
                send(dict(id="memory", type="prompt", message="/memory"))
                notice = until(
                    lambda event: (
                        event.get("method") == "notify"
                        and "Background memory usage" in event.get("message", "")
                    )
                )
                attempts, missing, total = memory_usage()
                assert f"fixture/tiny: {total} tokens" in notice.get("message", ""), (
                    notice
                )
                assert (
                    f"{attempts} requests; {missing} without token counts"
                    in notice["message"]
                ), notice
        finally:
            with contextlib.suppress(BrokenPipeError):
                p.stdin.close()
            try:
                p.wait(timeout=3)
            except subprocess.TimeoutExpired:
                p.terminate()
                try:
                    p.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    p.kill()
                    p.wait()
            sel.close()
            p.stdout.close()
        assert p.returncode == 0, (
            case,
            p.returncode,
            (root / f"{case}.stderr").read_text(),
        )


def tool_result(case, fragment):
    return any(
        row["case"] == case and fragment in (row["tool_result"] or "")
        for row in requests
    )


def memory_usage():
    database = agent / "studio-personal-memory" / "sessions.db"
    with sqlite3.connect(f"file:{database}?mode=ro", uri=True) as connection:
        attempts, reported, total, inputs, outputs = connection.execute(
            "select attempts, reported, total, input, output from studio_memory_usage "
            "where provider = 'fixture' and model = 'tiny'"
        ).fetchone()
    assert (total, inputs, outputs) == (reported * 15, reported * 10, reported * 5)
    return attempts, attempts - reported, total


try:
    run("disabled", first, ("A normal prompt with memory disabled.",), enabled=False)
    run("task-bound", first, ("A normal numbered task prompt.",), task_bound=True)
    run(
        "capture",
        first,
        (
            "OLDWINDOWMARKER is a one-off instruction.",
            f"Today only run {oneoff}",
            f"I always prefer {personal}. For this repository, our convention is {project}.",
        ),
        expected_note=personal,
    )
    run(
        "other-project",
        second,
        (f"Probe recall {personal}", f"Probe recall {project}", "Probe project write"),
    )
    run(
        "private",
        second,
        (
            f"Probe recall {personal}",
            "One quick check.",
            f"From now on, I prefer {private}.",
        ),
        True,
    )
    run(
        "correct",
        first,
        (f"No, I prefer {updated} instead of {personal}.",),
        expected_note=updated,
    )
    run("corrected", second, (f"Probe recall {updated}", f"Probe recall {personal}"))
    run("forget", first, (f"Probe forget {updated}",))
    run("forgotten", second, (f"Probe recall {updated}",))
    before = memory_usage()
    assert before[0] == sum(row["direct"] for row in requests), (before, requests)
    assert before[2] >= 30, before
    run(
        "unreported",
        first,
        ("One-time instruction.", "Another temporary task.", "A final temporary task."),
        expected_unreported=before[1] + 1,
    )
    run("usage", second, inspect_memory=True)
    assert memory_usage() == (before[0] + 1, before[1] + 1, before[2])
    assert any(
        row["case"] == "capture"
        and row["direct"]
        and "OLDWINDOWMARKER" not in row["tokens_in_payload"]
        for row in requests
    )
    assert not any(
        row["direct"] and "ASSISTANTMARKER" in row["tokens_in_payload"]
        for row in requests
    ), requests
    assert all(row["url"] == "/v1/chat/completions" for row in requests), requests
    assert tool_result("other-project", f"{personal} is a personal preference")
    assert tool_result("other-project", f'No memories found matching "{project}"')
    assert tool_result("other-project", 'expected one of ["user"]')
    for case in ("disabled", "private", "task-bound"):
        relevant = [row for row in requests if row["case"] == case]
        assert relevant and not any(
            row["direct"]
            or row["has_memory_policy"]
            or any(
                name.startswith("memory_") or name == "session_search"
                for name in row["available_tools"]
            )
            for row in relevant
        ), (case, relevant)
    assert tool_result("corrected", f"{updated} is the preferred workflow")
    assert tool_result("corrected", f'No memories found matching "{personal}"')
    assert tool_result("forget", '"success":true')
    assert tool_result("forgotten", f'No memories found matching "{updated}"')
    assert not (agent / "projects-memory").exists()
    memory_dir = agent / "studio-personal-memory"
    assert stat.S_IMODE(memory_dir.stat().st_mode) == 0o700
    database = memory_dir / "sessions.db"
    with sqlite3.connect(f"file:{database}?mode=ro", uri=True) as connection:
        assert connection.execute("select count(*) from sessions").fetchone() == (0,)
        assert connection.execute("select count(*) from memories").fetchone() == (0,)
    print(
        "Studio personal memory capture, recall, correction, forgetting, privacy, and token accounting passed."
    )
finally:
    server.shutdown()
    server.server_close()
    temporary.cleanup()
