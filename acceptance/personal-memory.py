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
project_correction = "TOPAZCORRECTION"
approval_lesson = "When someone approves a change direction, implement it and wait for separate approval to publish."
related_situation = "The team approved the change direction. Is it time to publish?"
updated = "INDIGOPERSONAL"
terra = "gpt-6.1-terra"
inherited = "inherited-reasoning"
assigned = "assigned-extractor"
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
        responses = self.path.endswith("/responses")
        msgs = req["input"] if responses else req["messages"]
        if responses and req.get("instructions"):
            msgs = [{"role": "system", "content": req["instructions"]}, *msgs]
        tools = [tool.get("function", tool) for tool in req.get("tools", [])]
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
            if self.server.case == "correct" and updated in user:
                ops = [
                    dict(
                        action="replace",
                        target="user",
                        old_text=personal,
                        content=updated + " is the preferred workflow",
                    )
                ]
            elif project_correction in user:
                ops = [dict(action="add", target="project", content=project_correction)]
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
                    dict(action="add", target="memory", content=approval_lesson),
                    dict(action="add", target="project", content=project + " is a repository convention"),
                    dict(action="add", target="user", content=personal + " is a personal preference"),
                ]
            content = json.dumps(dict(operations=ops))
        elif not tool_finished and "Probe project write" in user:
            tool = (
                "memory_add",
                {"target": "project", "content": "MANUALPROJECT should be rejected"},
            )
        elif not tool_finished and user == related_situation and "Use memory_search for the current situation" in system:
            tool = ("memory_search", {"query": "approval publish"})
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
                "phase": self.server.phase,
                "direct": direct,
                "model": req["model"],
                "authorization": self.headers.get("Authorization"),
                "reasoning_effort": req.get("reasoning", {}).get("effort") if responses else req.get("reasoning_effort"),
                "url": self.path,
                "stream": req.get("stream", False),
                "message_count": len(msgs),
                "tool": tool[0] if tool else None,
                "tool_result": str(msgs[-1].get("content")) if tool_finished else None,
                "has_memory_policy": "Use memory_search for the current situation" in system,
                "has_shared_guidance": "Keep the conditions that make the detail apply" in system
                and "Leave repository-specific facts and conventions" in system,
                "redirects_project_facts": "use target \"memory\" for non-user, non-failure facts" in system,
                "invites_project_notes": "durable environment or project facts" in system
                or any(
                    "project structure" in tool.get("description", "")
                    for tool in tools
                    if tool["name"] == "memory_add"
                ),
                "available_tools": [tool["name"] for tool in tools],
                "tokens_in_payload": [
                    v
                    for v in (
                        personal,
                        project,
                        project_correction,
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
        expected_reasoning = "medium" if req["model"] == assigned else "low"
        if direct and (self.server.case == "direct-failure" or responses and req.get("reasoning", {}).get("effort") != expected_reasoning):
            data = json.dumps({"error": {"message": "Fixture memory request rejected: low reasoning is required", "type": "invalid_request_error"}})
            self.send_response(400)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data.encode())))
            self.end_headers()
            self.wfile.write(data.encode())
            return
        if responses:
            assert tool is None, (self.server.case, tool)
            item = dict(
                type="message",
                id="msg_fixture",
                role="assistant",
                content=[dict(type="output_text", text=content, annotations=[])],
            )
            packets = [
                dict(type="response.output_item.done", output_index=0, item=item),
                dict(
                    type="response.completed",
                    response=dict(
                        id="resp_fixture",
                        status="completed",
                        output=[item],
                        usage=dict(input_tokens=10, output_tokens=5, total_tokens=15),
                    ),
                ),
            ]
            data = "".join(f"event: {packet['type']}\ndata: {json.dumps(packet)}\n\n" for packet in packets)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(data.encode())))
            self.end_headers()
            self.wfile.write(data.encode())
            return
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
                    "models": [
                        {"id": "tiny"},
                        {
                            "id": inherited,
                            "api": "openai-responses",
                            "reasoning": True,
                            "samplingParams": {"reasoning": {"effort": "high"}},
                            "samplingParamsByThinkingLevel": {
                                "low": {"reasoning": {"effort": "high"}}
                            },
                        },
                        {
                            "id": terra,
                            "reasoning": True,
                            "samplingParams": {"model": "other-only"},
                            "samplingParamsByThinkingLevel": {
                                "low": {"reasoning_effort": "high"}
                            },
                        },
                        {
                            "id": "other-endpoint",
                            "reasoning": True,
                            "baseUrl": f"http://127.0.0.1:{server.server_port}/unexpected/v1",
                        },
                    ],
                },
                "other": {
                    "baseUrl": f"http://127.0.0.1:{server.server_port}/unexpected/v1",
                    "api": "openai-completions",
                    "apiKey": "fixture",
                    "models": [{"id": "tiny"}, {"id": "other-only"}],
                },
                "memory-fixture": {
                    "baseUrl": f"http://127.0.0.1:{server.server_port}/memory/v1",
                    "api": "openai-responses",
                    "apiKey": "memory-key",
                    "models": [{
                        "id": assigned,
                        "reasoning": True,
                        "thinkingLevelMap": {"off": None, "minimal": None},
                        "samplingParams": {"model": "other-only", "reasoning": {"effort": "high"}},
                        "samplingParamsByThinkingLevel": {"medium": {"reasoning": {"effort": "high"}}},
                    }],
                },
                "unauthenticated": {
                    "baseUrl": f"http://127.0.0.1:{server.server_port}/unauthenticated/v1",
                    "api": "openai-responses",
                    "models": [{"id": assigned, "reasoning": True}],
                },
                "bedrock-mantle": {
                    "baseUrl": f"http://127.0.0.1:{server.server_port}/disallowed/v1",
                    "api": "openai-responses",
                    "apiKey": "disallowed-key",
                    "models": [{"id": assigned, "reasoning": True}],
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
    extraction_model=None,
    expected_extractor=None,
    expected_warning=None,
    inspect_review=False,
    lead_model="tiny",
    extraction_assignment=None,
    expected_selection=None,
    expected_failure=None,
    switch_lead=None,
):
    usage_model = expected_extractor or "tiny"
    usage_provider = extraction_assignment["provider"] if extraction_assignment else "fixture"
    starting_tokens = memory_usage(usage_model, usage_provider)[2] if inspect_review else 0
    server.case = case
    server.phase = "initial"
    settings = "[personalMemory]\nenabled = " + str(enabled).lower() + "\n"
    if extraction_model is not None:
        settings += f"model = {json.dumps(extraction_model)}\n"
    if extraction_assignment is not None:
        for role in ("lead", "worker", "reviewer", "explorer"):
            settings += f'\n[profile.{role}]\nprovider = "fixture"\nmodel = "tiny"\nreasoning = "off"\n'
        settings += "\n[profile.memory]\n" + "".join(
            f"{key} = {json.dumps(value)}\n" for key, value in extraction_assignment.items()
        )
    config.write_text(settings)
    args = [
        studio,
        "lead",
        "--",
        "--mode",
        "rpc",
        "--offline",
        "--no-mcp",
        "--model",
        f"fixture/{lead_model}",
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
            for index, message in enumerate(prompts):
                if switch_lead is not None and index == 3:
                    deadline = time.monotonic() + 5
                    while time.monotonic() < deadline:
                        if memory_usage(usage_model, usage_provider)[2] > starting_tokens:
                            break
                        time.sleep(0.05)
                    else:
                        raise AssertionError((case, "first extraction did not settle before switching models"))
                    send(dict(id="switch-lead", type="set_model", provider=switch_lead[0], modelId=switch_lead[1]))
                    switched = until(lambda event: event.get("id") == "switch-lead")
                    assert switched.get("success"), switched
                    server.phase = "switched"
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
            if inspect_review:
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    minimum = starting_tokens + (15 if switch_lead else 0)
                    if memory_usage(usage_model, usage_provider)[2] > minimum:
                        break
                    time.sleep(0.05)
                else:
                    raise AssertionError((case, "review did not return usage", memory_usage(usage_model, usage_provider)))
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
                assert approval_lesson in notice.get("message", ""), notice
                attempts, missing, total = memory_usage()
                assert f"fixture/tiny: {total} tokens" in notice.get("message", ""), (
                    notice
                )
                assert (
                    f"{attempts} requests; {missing} without token counts"
                    in notice["message"]
                ), notice
            if expected_extractor is not None:
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    if memory_usage(expected_extractor, usage_provider)[0] > 0:
                        break
                    time.sleep(0.05)
                else:
                    raise AssertionError(
                        (case, "extractor usage not recorded", requests)
                    )
            if expected_warning is not None:
                if not any(expected_warning in event.get("message", "") for event in events):
                    until(lambda event: event.get("method") == "notify" and expected_warning in event.get("message", ""))
                notices = [
                    event.get("message", "")
                    for event in events
                    if event.get("method") == "notify"
                ]
                assert sum(expected_warning in message for message in notices) == 1, (
                    notices
                )
            if expected_selection is not None or expected_failure is not None:
                send(dict(id="memory-status", type="prompt", message="/memory"))
                notice = until(
                    lambda event: event.get("method") == "notify"
                    and "Memory extraction:" in event.get("message", "")
                )
                if expected_selection is not None:
                    assert expected_selection in notice.get("message", ""), notice
                if expected_failure is not None:
                    assert "Last extraction failure:" in notice.get("message", "") and expected_failure in notice["message"], notice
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
        return events


def tool_result(case, fragment):
    return any(
        row["case"] == case and fragment in (row["tool_result"] or "")
        for row in requests
    )


def memory_usage(model="tiny", provider="fixture"):
    database = agent / "studio-personal-memory" / "usage.db"
    with sqlite3.connect(f"file:{database}?mode=ro", uri=True) as connection:
        row = connection.execute(
            "select attempts, reported, total, input, output from studio_memory_usage "
            "where provider = ? and model = ?",
            (provider, model),
        ).fetchone()
    if row is None:
        return (0, 0, 0)
    attempts, reported, total, inputs, outputs = row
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
            f"Today only run {oneoff}.",
            f"I always prefer {personal}. We learned that {approval_lesson} For this repository, our convention is {project}.",
        ),
        expected_note=personal,
    )
    run("related-situation", second, (related_situation,))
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
            "Check the next item as well.",
            f"From now on, I prefer {private}.",
        ),
        True,
    )
    run(
        "correct",
        first,
        ("Review how we normally work.", "Let's go over the approach.", f"No, I prefer {updated} instead of {personal}."),
        expected_note=updated,
    )
    run(
        "project-correction",
        first,
        ("Review this repository's rules.", "Check how they apply.", f"No, use {project_correction} for this repository only."),
        inspect_review=True,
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
    transient_prompts = (
        "One quick check.",
        "Next only for this task.",
        "Last check today.",
    )
    run(
        "terra",
        first,
        transient_prompts,
        extraction_model=terra,
        expected_extractor=terra,
    )
    terra_calls = [row for row in requests if row["case"] == "terra" and row["direct"]]
    assert terra_calls and all(
        row["model"] == terra and row["reasoning_effort"] == "low"
        for row in terra_calls
    ), terra_calls
    assert memory_usage(terra) == (len(terra_calls), 0, 15 * len(terra_calls))
    run(
        "inherited-reasoning",
        first,
        transient_prompts,
        lead_model=inherited,
        expected_extractor=inherited,
        inspect_review=True,
    )
    inherited_calls = [row for row in requests if row["case"] == "inherited-reasoning"]
    assert any(row["direct"] for row in inherited_calls), inherited_calls
    assert all(
        row["model"] == inherited
        and row["reasoning_effort"] == ("low" if row["direct"] else "high")
        for row in inherited_calls
    ), inherited_calls
    assert memory_usage(inherited) == (1, 0, 15), inherited_calls
    assert all(row["reasoning_effort"] is None for row in requests if row["model"] == "tiny"), requests
    failures = run(
        "direct-failure",
        first,
        transient_prompts,
        expected_warning="Memory auto-review failed. Direct:",
        expected_selection="fixture/tiny · reasoning off (lead model)",
        expected_failure="Fixture memory request rejected",
    )
    failure_notices = [event["message"] for event in failures if event.get("method") == "notify"]
    assert any(
        "Fixture memory request rejected" in message and "Subprocess fallback is disabled" in message
        for message in failure_notices
    ), failure_notices
    assert not any("both transports" in message or "llmModelOverride" in message for message in failure_notices), failure_notices
    for model in ("other-only", "other-endpoint", "tiny"):
        case = f"unavailable-{model}"
        run(
            case,
            first,
            transient_prompts,
            extraction_model=model,
            expected_warning=f"fixture/{model} is unavailable.",
        )
        assert not any(row["case"] == case and row["direct"] for row in requests), case
    assignment = {"provider": "memory-fixture", "model": assigned, "reasoning": "medium"}
    run(
        "assigned",
        first,
        transient_prompts * 2,
        extraction_model="missing-legacy-model",
        extraction_assignment=assignment,
        expected_extractor=assigned,
        inspect_review=True,
        switch_lead=("other", "tiny"),
        expected_selection=f"memory-fixture/{assigned} · reasoning medium (profile.memory)",
    )
    assigned_calls = [row for row in requests if row["case"] == "assigned" and row["direct"]]
    assert {row["phase"] for row in assigned_calls} == {"initial", "switched"}, assigned_calls
    assert all(
        row["model"] == assigned
        and row["reasoning_effort"] == "medium"
        and row["url"] == "/memory/v1/responses"
        and row["authorization"] == "Bearer memory-key"
        for row in assigned_calls
    ), assigned_calls
    assert memory_usage(assigned, "memory-fixture") == (len(assigned_calls), 0, 15 * len(assigned_calls))
    assigned_foreground = [row for row in requests if row["case"] == "assigned" and not row["direct"]]
    assert [row["url"] for row in assigned_foreground] == ["/v1/chat/completions"] * 3 + ["/unexpected/v1/chat/completions"] * 3, assigned_foreground
    for case, selection, warning in (
        ("unsupported-reasoning", {**assignment, "reasoning": "off"}, f"memory-fixture/{assigned} does not support off reasoning."),
        ("unavailable-assignment", {**assignment, "model": "missing"}, "memory-fixture/missing is unavailable."),
        ("unauthenticated-assignment", {**assignment, "provider": "unauthenticated"}, f"unauthenticated/{assigned} has no configured credentials."),
        ("disallowed-endpoint", {**assignment, "provider": "bedrock-mantle"}, f"bedrock-mantle/{assigned} has an unsupported provider endpoint."),
    ):
        run(
            case,
            first,
            transient_prompts,
            extraction_assignment=selection,
            expected_warning=warning,
            expected_selection=warning,
        )
        assert not any(row["case"] == case and row["direct"] for row in requests), case
    assert all(row["model"] == (inherited if row["case"] == "inherited-reasoning" else "tiny") for row in requests if not row["direct"]), (
        requests
    )
    assert any(
        row["case"] == "capture"
        and row["direct"]
        and "OLDWINDOWMARKER" not in row["tokens_in_payload"]
        for row in requests
    )
    assert any(
        row["case"] == "capture" and row["direct"] and "ASSISTANTMARKER" in row["tokens_in_payload"]
        for row in requests
    ), requests
    assert all(
        row["url"] == ("/v1/responses" if row["case"] == "inherited-reasoning" else "/v1/chat/completions")
        for row in requests if row["case"] != "assigned"
    ), requests
    assert tool_result("other-project", f"{personal} is a personal preference")
    assert tool_result("other-project", f'No memories found matching "{project}"')
    assert tool_result("other-project", "Project memory is not available")
    assert tool_result("related-situation", approval_lesson), (
        [row for row in requests if row["case"] == "related-situation"],
        (root / "related-situation.stderr").read_text(),
    )
    assert any(
        row["case"] == "project-correction" and row["direct"] and project_correction in row["tokens_in_payload"]
        for row in requests
    ), [row for row in requests if row["case"] == "project-correction"]
    assert all(row["has_shared_guidance"] for row in requests if row["direct"]), requests
    assert not any(row["redirects_project_facts"] or row["invites_project_notes"] for row in requests), requests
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
        assert connection.execute("select target, project, content from memories").fetchall() == [
            ("memory", None, approval_lesson),
        ]
    for notes in memory_dir.glob("*.md"):
        assert project_correction not in notes.read_text(), notes
    late_agent = root / "late-agent"
    late_agent.mkdir()
    (late_agent / "hermes-memory-config.json").write_text(
        json.dumps(dict(nudgeInterval=1, flushOnShutdown=False, flushOnCompact=False))
    )
    late_config = root / "late-studio.toml"
    late_config.write_text("[personalMemory]\nenabled = true\n")
    subprocess.run(
        ["bun", str(Path(__file__).with_name("personal-memory-shutdown.mjs"))],
        env={**env, "PI_CODING_AGENT_DIR": str(late_agent), "STUDIO_CONFIG": str(late_config)},
        check=True,
        timeout=15,
    )
    print(
        "Studio personal memory capture, recall, correction, forgetting, privacy, token accounting, inherited reasoning, explicit model assignment, Terra routing, and direct-failure diagnostics passed."
    )
finally:
    server.shutdown()
    server.server_close()
    temporary.cleanup()
