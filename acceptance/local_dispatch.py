"""Native Zellij approval, guarded claim, Pi steering, review and pane-loss acceptance."""

import json
import shlex
import sqlite3
import subprocess
from pathlib import Path
from threading import Event
from time import monotonic
from urllib.request import Request, urlopen

from local_fixture import Fixture, Report, Scenario
from local_provider import ADMITTED_MODEL, Provider, TextDelta, ToolDelta, tool_delta
from socrates_fixture import CompletionRequest, READ_TOOL, document_read_result, document_revision, message_text
from zellij_terminal import Terminal

GUIDANCE = "Use the agreed marker. Keep all changes inside your owned path."
TASKS = [
    {
        "key": "first", "title": "Write accepted marker",
        "description": "Use the operator guidance to create first.txt.",
        "acceptance": "first.txt contains the accepted marker.",
        "owns": ["first.txt"], "check": ["/usr/bin/grep", "-qx", "accepted marker", "first.txt"],
    },
    {
        "key": "second", "title": "Consume accepted marker",
        "description": "Read first.txt before writing second.txt.",
        "acceptance": "second.txt reflects the accepted marker.",
        "owns": ["second.txt"], "check": ["/usr/bin/test", "-f", "second.txt"],
        "blockedBy": ["first"],
    },
    {
        "key": "held", "title": "Hold until the target is gone",
        "description": "Create third.txt when released.",
        "acceptance": "third.txt is present.",
        "owns": ["third.txt"], "check": ["/usr/bin/test", "-f", "third.txt"],
        "hold": True,
    },
]


QUESTION = "Should the second worker consume the first worker's marker?"
WAIT = "Wait for first.txt"
STALE_BREAKDOWN = "Update the work breakdown against the current frozen specification before approval"
COVERAGE = {
    "problem-first": "Two workers must agree which marker is authoritative.",
    "interpretation": "D1 specifies which result the second worker consumes.",
    "clarity": "Each task names its output file and expected contents.",
    "scope": "Only first.txt, second.txt and third.txt are in scope.",
    "context": "The second worker runs in its own checkout.",
    "parsimony": "One predecessor edge transfers the accepted change.",
    "success": "R1 requires verified output in the dependent checkout.",
    "verification": "Each task has an executable check on its own output.",
    "constraints": "The third worker stays on hold until explicitly released.",
    "stakeholders": "The operator approves and steers the interactive workers.",
    "risk": "The ownership check fences writes outside each named output.",
    "execution-readiness": "Each worker has a named file, check and admission rule.",
    "harmony": "The dependency in the plan matches the operator decision D1.",
    "modularity": "Each worker owns one distinct output file.",
    "policy-mechanism-separation": "D1 sets the dependency and Beads enforces readiness.",
    "robustness": "The worker must pass verification and review before satisfying the dependency.",
    "repair": "A lost worker pane must preserve the checkout and claim for inspection.",
    "least-surprise": "Operator guidance remains in the selected worker's pane.",
    "regression-protection": "The interactive fixture exercises dependency gating and pane loss.",
}


def dispatch_spec(resolved: bool, *, ordered: bool = False) -> dict:
    pending = {}
    if not resolved:
        pending.update({
            "interpretation": "D1 still allows two sources for the second worker's marker.",
            "parsimony": "The need for a predecessor edge depends on D1.",
        })
    if not ordered:
        pending.update({
            "execution-readiness": "The second worker's start rule still needs a verified dependency.",
            "harmony": "The proposed dependency must be reconciled with D1.",
        })
    return {
        "objective": "Verify the interactive marker handoff.",
        "scope": ["The three named marker files in disposable worktrees"],
        "requirements": [{"id": "R1", "outcome": "Produce the three agreed marker files.",
                          "acceptance": "Each per-task check passes and the held worker waits for release."}],
        "decisions": [{"id": "D1", "decision": "Choose the source of the second worker's marker.",
                       "basis": "decided" if resolved else "observed",
                       "evidence": WAIT if resolved else "The task brief leaves the marker source open.",
                       "disposition": "resolved" if resolved else "open",
                       "uncertainty": "None" if resolved else "The answer determines the dependency edge."},
                      {"id": "D2", "decision": "All three marker files integrate locally.",
                       "basis": "decided", "evidence": "The operator requested local delivery without pull requests.",
                       "disposition": "resolved", "uncertainty": "None"}],
        "deliveryPolicy": {"decisionId": "D2", "pullRequests": "none"},
        "blockingQuestions": [] if resolved else [QUESTION],
        "coverage": {"domains": ["engineering"], "assessments": [
            {"propertyId": key, "status": "partial" if key in pending else "satisfied",
             "reason": pending.get(key, reason)}
            for key, reason in COVERAGE.items()
        ]},
    }


def dispatch_plan(ordered: bool) -> dict:
    tasks = [dict(task, requirements=["R1"], assignment={
        "capability": "standard", "reasoning": "off",
    }) for task in TASKS]
    if not ordered:
        tasks[1].pop("blockedBy")
        tasks[1]["description"] = "The marker source is pending decision D1."
    return {"summary": "Exercise guarded interactive delivery", "tasks": tasks}


def discovery_response(request: CompletionRequest) -> ToolDelta | TextDelta:
    messages = request["messages"]
    reading = document_read_result(messages)
    last = messages[-1] if reading is None else messages[-3]

    def revise(call, name, draft):
        if reading is None:
            return tool_delta(f"read-{call}", READ_TOOL, {})
        kind = "plan" if name == "draft_implementation_plan" else "specification"
        revision = document_revision(reading, kind)
        assert revision is not None, (kind, reading)
        return tool_delta(call, name, {**draft, "expectedRevision": revision})

    if last["role"] == "user":
        prompt = message_text(last)
        if prompt.startswith("Begin Socrates discovery"):
            return tool_delta("open-spec", "draft_socrates_specification", dispatch_spec(False))
        if prompt.startswith("The operator froze"):
            return {"role": "assistant", "content": "Reviewing the frozen plan."}
        assert STALE_BREAKDOWN in prompt, last
        if prompt.startswith("Continue the saved Socrates discovery automatically."):
            assert sum(message_text(message).startswith("Continue the saved Socrates discovery automatically.")
                       for message in messages) == 1, messages
            return {"role": "assistant", "content": "The automatic retry left the plan unchanged."}
        assert prompt.startswith("Resume Socrates discovery for the frozen specification."), last
        return revise("relink-frozen-plan", "draft_implementation_plan", dispatch_plan(True))
    assert last["role"] == "tool", last
    result = message_text(last)
    call = last.get("tool_call_id")
    if call == "open-spec":
        assert "Draft saved" in result, result
        return tool_delta("provisional-plan", "draft_implementation_plan", dispatch_plan(False))
    if call == "provisional-plan":
        assert "Draft saved" in result, result
        return revise("assess-provisional-plan", "draft_socrates_specification", dispatch_spec(False))
    if call == "assess-provisional-plan":
        assert "Draft saved" in result, result
        return tool_delta("ask-dependency", "ask_user_question", {
            "decisionId": "D1", "question": QUESTION, "options": [
                {"label": WAIT, "description": "Consume the accepted result after verification."},
                {"label": "Generate independently", "description": "Start both workers immediately."},
            ],
        })
    if call == "ask-dependency":
        assert WAIT in result, result
        return revise("resolved-spec", "draft_socrates_specification", dispatch_spec(True))
    if call == "resolved-spec":
        assert "Draft saved" in result, result
        return revise("updated-plan", "draft_implementation_plan", dispatch_plan(True))
    if call == "updated-plan":
        assert "Draft saved" in result, result
        return revise("assess-updated-plan", "draft_socrates_specification", dispatch_spec(True, ordered=True))
    if call == "relink-frozen-plan":
        assert "Draft saved" in result, result
        return {"role": "assistant", "content": "The frozen plan is ready for approval."}
    assert call == "assess-updated-plan" and "Properties satisfied" in result, last
    return {"role": "assistant", "content": "The dependency is recorded in the plan."}


class DispatchProvider(Provider):
    first = Event()
    release_first = Event()
    reviewer = Event()
    release_reviewer = Event()
    second = Event()
    release_second = Event()

    def do_POST(self) -> None:
        try:
            super().do_POST()
        except BrokenPipeError:
            if not self.second.is_set():
                raise

    def respond(self, request: CompletionRequest) -> ToolDelta | TextDelta:
        messages = request["messages"]
        names = {tool["function"]["name"] for tool in request.get("tools", [])}
        user = [message_text(item) for item in messages if item["role"] == "user"]
        tools = [message_text(item) for item in messages if item["role"] == "tool"]
        if "draft_implementation_plan" in names or (
            not names and messages[-1]["role"] == "user"
            and message_text(messages[-1]).startswith(("The operator froze", "Continue the saved Socrates discovery automatically.",
                                                       "Resume Socrates discovery for the frozen specification."))
        ):
            return discovery_response(request)
        assert not names.intersection({"bash", "powershell", "subagent", "task_submit_result"}), names
        if "review_context" in names:
            assert not names.intersection({"edit", "write"}), names
            if not tools:
                assert "exitCode\":0" in user[0], user
                self.reviewer.set()
                assert self.release_reviewer.wait(60)
                return tool_delta("read-revision", "read", {"path": "first.txt"})
            if len(tools) == 1:
                assert "accepted marker" in tools[0], tools
                return tool_delta("record-cold-read", "review_context", {
                    "behavior": "The first line of first.txt contains the marker.",
                    "changeSite": "Change the first line of first.txt and keep it newline-terminated.",
                })
            return {"role": "assistant", "content": '{"approved":true,"summary":"Verified marker at first.txt:1"}'}
        assert {"write", "edit", "read"} <= names, names
        if "Consume accepted marker" in user[0]:
            self.second.set()
            assert self.release_second.wait(60)
            return {"role": "assistant", "content": '{"summary":"Worker should exit before this response"}'}
        assert "Write accepted marker" in user[0], user
        if not tools:
            self.first.set()
            assert self.release_first.wait(60)
            return tool_delta("try-outside-scope", "write", {"path": "outside.txt", "content": "refused"})
        assert user.count(GUIDANCE) == 1, user
        if len(tools) == 1:
            assert "outside the accepted ownership scope" in tools[0], tools
            return tool_delta("write-accepted", "write", {"path": "first.txt", "content": "accepted marker\n"})
        return {"role": "assistant", "content": '{"summary":"Wrote the accepted marker at first.txt:1"}'}


def exercise_interactive_dispatch(fixture: Fixture, terminal: Terminal, lead: int, _tab: int, report: Report) -> None:
    source = fixture.options.beads
    supervision = fixture.options.scenario is Scenario.SUPERVISION

    def get(path: str) -> dict:
        request = Request(source["url"] + "/v0/beads/" + path,
                          headers={"Bd-Project-Id": source["projectId"]})
        with urlopen(request, timeout=3) as response:
            return json.load(response)

    configuration = Path(fixture.env["STUDIO_CONFIG"])
    config = json.loads(configuration.read_text())
    config["runtime"] = {
        "enabled": True, "concurrency": 1, "pollMs": 1000,
        "projects": [{
            "root": str(fixture.options.repository.resolve()), "source": source,
            "base": "HEAD", "beadsWorkspace": str(fixture.options.repository),
            "beadsExecutable": fixture.options.bd, "beadsDatabase": get("context")["database"],
        }],
    }
    if supervision:
        # Exercise the real scheduler without the interactive fixture's Zellij
        # launch-fault injection. The lead still runs in the native terminal.
        config["integrations"]["zellij"]["enabled"] = False
    configuration.write_text(json.dumps(config))
    settings_path = Path(fixture.env["PI_CODING_AGENT_DIR"]) / "settings.json"
    settings = json.loads(settings_path.read_text())
    settings["compaction"] = {"enabled": False}
    settings_path.write_text(json.dumps(settings))
    fixture.execute(["git", "config", "user.name", "Interactive fixture"])
    fixture.execute(["git", "config", "user.email", "fixture@example.invalid"])
    fixture.execute([fixture.options.bd, "--sandbox", "-C", str(fixture.options.repository), "context", "--json"])

    def state() -> dict:
        return json.loads(fixture.execute([fixture.driver, "runtime", "status", "--json"]).stdout)

    def type_line(pane: int, text: str) -> None:
        terminal.send_to_pane(pane, text)
        terminal.write_to_pane(pane, 13)

    def capture(pane: int = lead) -> str:
        return terminal.capture_pane(pane, full=True)

    def frame(name: str) -> None:
        for extension, ansi in (("txt", False), ("ansi", True)):
            (fixture.artifacts / f"{name}.{extension}").write_text(terminal.capture_pane(lead, ansi=ansi))

    def live_wait(description: str, predicate) -> None:
        deadline = monotonic() + 110
        while monotonic() < deadline:
            if predicate():
                return
            terminal.pty.drain(0.4)
        raise AssertionError(f"Timed out waiting for {description}\n{capture()}")

    def confirm_review(action: str, capture_name: str | None = None, *, confirm: bool = True) -> None:
        for _ in range(20):
            if f"Enter {action}" in terminal.capture_pane(lead):
                if capture_name:
                    frame(capture_name)
                if confirm:
                    terminal.write_to_pane(lead, 13)
                return
            terminal.write_to_pane(lead, 13)
            terminal.pty.drain(0.15)
        raise AssertionError(f"Review action {action} did not appear")

    diagnostics = fixture.artifacts / "interactive-supervisor.log"
    supervisor_command = (
        [fixture.driver, "runtime", "serve"] if supervision
        else ["bun", str(fixture.options.root / "acceptance/interactive-supervisor.ts")]
    )
    with diagnostics.open("w") as log, subprocess.Popen(
        supervisor_command,
        cwd=fixture.options.repository, env=fixture.env, stdout=log, stderr=subprocess.STDOUT,
    ) as supervisor:
        try:
            terminal.until("fixture supervisor", lambda: state()["live"])
            terminal.pty.send(b"\x1b")  # Dismiss Zellij's first-run overlay in the owned fixture.
            terminal.pty.drain(0.2)
            type_line(lead, f"cd {shlex.quote(str(fixture.options.repository))} && exec "
                      f"{shlex.quote(fixture.driver)} lead -- --offline --no-mcp --model openai-codex/gpt-6.1-sol")
            terminal.until("native lead", lambda: "⊛ 6.1" in capture())
            database = Path(fixture.env["STUDIO_STATE_DIR"]) / "discoveries.sqlite"

            def discovery() -> dict:
                with sqlite3.connect(database) as db:
                    [row] = db.execute("SELECT record FROM discoveries")
                return json.loads(row[0])

            if supervision:
                type_line(lead, "/socrates Live Codex approval and supervision")
                type_line(lead, "Plan a local-only change in this disposable Git project. Produce one.txt with alpha and two.txt with beta, "
                          'each in its own bead with its exact executable argv check: ["/usr/bin/grep","-qx","alpha","one.txt"] '
                          'and ["/usr/bin/grep","-qx","beta","two.txt"]. Put the arrays verbatim in the controller-owned check fields. '
                          "Workers have file tools only. The controller runs both executable checks, including alpha’s check "
                          "before beta is admitted. The beta worker only reads one.txt, checks its text is alpha, and writes two.txt. "
                          "Do not require the beta worker to execute alpha’s command or obtain new permission. "
                          "The approved plan authorizes both writes. No PRs or extra deliverables. "
                          "Use the native decision panel to ask whether the beta worker should first read the verified alpha file "
                          "or whether the two markers should be produced independently. Give each option weighted benefits and costs, "
                          "and recommend requiring alpha first so the beta worker can check it before writing. "
                          "After I answer, settle the specification and draft the approved dependency as an explicit graph edge. "
                          "Use bead titles Write alpha marker and Write beta marker. "
                          "Save two requirements with the outcomes Produce the alpha marker and Produce the beta marker after checking alpha. "
                          "Keep the readable scope, requirements, decision and bead descriptions concise. "
                          "Keep command syntax in the check fields only. Map the corresponding requirement to each bead, "
                          "and mention reading one.txt in the beta bead description.")
                live_wait("the Codex model's native decision panel", lambda: "╭─ Decision" in capture())
                frame("01-socrates-decision")
                prompt = discovery()["specification"]["exchange"]["prompt"]
                options = prompt["options"]
                recommendation = prompt.get("recommendation")
                assert recommendation and all(option.get("tradeoffs") for option in options), prompt
                assert not get("issues")["items"], "Beads changed while the decision was open"
                labels = [option["label"] for option in options]
                for _ in range(labels.index(recommendation["option"])):
                    terminal.write_to_pane(lead, ord("j"))
                frame("02-model-recommendation")
                terminal.write_to_pane(lead, 13)
                live_wait("review of the execution plan", lambda: "▸ Overview" in terminal.capture_pane(lead))
                assert not get("issues")["items"], "Beads changed before the operator approved the plan"
                proposal = discovery()
                tasks = {tuple(task["check"]): task for task in proposal["leadPlan"]["draft"]["tasks"]}
                alpha = tasks[("/usr/bin/grep", "-qx", "alpha", "one.txt")]
                beta = tasks[("/usr/bin/grep", "-qx", "beta", "two.txt")]
                assert len(tasks) == 2 and alpha["blockedBy"] == [] and beta["blockedBy"] == [alpha["key"]], tasks
                assert "one.txt" in beta["description"], beta
                requirements = {item["id"]: item["outcome"] for item in proposal["specification"]["draft"]["requirements"]}
                assert alpha["requirements"] and beta["requirements"] and alpha["requirements"] != beta["requirements"], tasks
                overview = " ".join(terminal.capture_pane(lead).split())
                assert "After " + alpha["title"] in overview, overview
                for task in [alpha, beta]:
                    for identifier in task["requirements"]:
                        assert identifier + " " + requirements[identifier] in overview, overview
                frame("03-reviewed-graph")
                confirm_review("Specification")
                live_wait("the specification tab", lambda: "▸ Specification" in terminal.capture_pane(lead))
                frame("04-reviewed-specification")
                confirm_review("Bead details")
                live_wait("the bead details tab", lambda: "▸ Bead details" in terminal.capture_pane(lead))
                frame("05-reviewed-bead-details")
                confirm_review("approve spec and queue work", "06-plan-approval", confirm=False)
                assert not get("issues")["items"], "Review navigation queued beads before approval"
                terminal.write_to_pane(lead, 13)
                terminal.until("confirmed handoff", lambda: discovery().get("handoff", {}).get("phase") == "complete")
                approved_graph = discovery()["graph"]
                assert "root" in approved_graph and len(approved_graph) == 3, approved_graph
                assert {item["id"] for item in get("issues")["items"]} == set(approved_graph.values())
                frame("07-confirmed-handoff")
                report["interactive_dispatch"] = {"approvedGraph": approved_graph, "handoff": "confirmed"}
                type_line(lead, "/goal")

                def monitoring() -> bool:
                    viewport = terminal.capture_pane(lead).partition("╭─ Supervision goal")[2]
                    return beta["title"] in viewport and ("0/2 verified" in viewport or "1/2 verified" in viewport)

                live_wait("the open supervision view before completion", monitoring)
                frame("08-supervising")
                live_wait("automatic supervision turn", lambda:
                          discovery()["handoff"]["supervision"]["dispatched"].count("approved") == 1)

                ids = set(approved_graph.values()) - {approved_graph["root"]}

                def completed() -> dict:
                    attempts = {attempt["bead"]["id"]: attempt for attempt in state()["attempts"]
                                if "bead" in attempt and attempt["bead"]["id"] in ids}
                    return attempts if set(attempts) == ids and all(
                        attempt["phase"] == "complete" for attempt in attempts.values()
                    ) else {}

                live_wait("both runtime attempts complete", completed)
                attempts = completed()
                for attempt in attempts.values():
                    assert attempt["verification"]["exitCode"] == 0 and attempt["review"] and attempt["integration"], attempt
                    _, _, expected, path = attempt["check"]
                    assert fixture.execute(["git", "show", f"{attempt['integration']}:{path}"]).stdout == expected + "\n"
                alpha_attempt = attempts[approved_graph[alpha["key"]]]
                beta_attempt = attempts[approved_graph[beta["key"]]]
                fixture.execute(["git", "merge-base", "--is-ancestor", alpha_attempt["integration"], beta_attempt["integration"]])
                assert fixture.execute(["git", "show", f"{beta_attempt['integration']}:one.txt"]).stdout == "alpha\n"
                for bead in ids:
                    issue = get(f"issues/{bead}")
                    assert issue["id"] == bead and issue["status"] == "closed", issue
                live_wait("the lead receives verified completion with the monitor open",
                          lambda: "Studio supervision · Complete" in capture())
                live_wait("completed goal status", lambda: all(
                    text in terminal.capture_pane(lead) for text in
                    ["Supervision goal · Complete", "2/2 verified", "Reviewed and integrated", "Root bead"]
                ))
                screen = terminal.capture_pane(lead)
                for attempt in attempts.values():
                    assert attempt["integration"][:8] in screen, screen
                frame("09-complete")
                report["interactive_dispatch"]["completedBeads"] = sorted(ids)
                report["interactive_dispatch"]["verifiedDependency"] = [approved_graph[alpha["key"]], approved_graph[beta["key"]]]
                return

            type_line(lead, "/socrates Interactive markers, local integration only")
            terminal.until("operator decision opens", lambda: WAIT in capture() and "Generate independently" in capture())
            provisional = discovery()
            assert provisional["specification"]["status"] == "interrogating"
            assessments = provisional["specification"]["draft"]["coverage"]["assessments"]
            assert {item["propertyId"] for item in assessments} == set(COVERAGE)
            assert provisional["leadPlan"]["draft"]["tasks"][1]["blockedBy"] == []
            assert provisional["specification"]["draft"]["deliveryPolicy"] == {"decisionId": "D2", "pullRequests": "none"}
            assert all(task["delivery"] == "local" for task in provisional["leadPlan"]["draft"]["tasks"])
            assert get("issues")["items"] == []
            # Keep the standalone freeze path under test here. The combined review is exercised in Socrates status.
            config["integrations"]["worktrees"]["enabled"] = False
            configuration.write_text(json.dumps(config))
            terminal.write_to_pane(lead, 13)
            terminal.until("operator decision incorporated", lambda: "The dependency is recorded in the plan." in capture())
            assert discovery()["leadPlan"]["draft"]["tasks"][1]["blockedBy"] == ["first"]
            terminal.until("operator reviews specification", lambda: "Freeze specification" in capture())
            config["integrations"]["worktrees"]["enabled"] = True
            configuration.write_text(json.dumps(config))
            with sqlite3.connect(database) as db:
                db.execute("UPDATE discoveries SET record = json_set(record, '$.planSpecificationRevision', 'fixture-stale')")
            confirm_review("freeze spec")
            terminal.until("one automatic retry reports the retained blocker", lambda:
                           "The automatic retry left the plan unchanged." in " ".join(capture().split())
                           and "Resume with /socrates." in " ".join(capture().split()))
            assert discovery()["planSpecificationRevision"] == "fixture-stale"
            assert get("issues")["items"] == []
            type_line(lead, "/socrates")
            terminal.until("frozen plan reconciled", lambda:
                           discovery().get("planSpecificationRevision") not in (None, "fixture-stale"))
            assert discovery()["specification"]["status"] == "frozen"
            terminal.until("automatic review displays detached worker session placement", lambda:
                           "Studio-owned Zellij worker session" in " ".join(capture().split()))
            (fixture.artifacts / "interactive-approval.ansi").write_text(terminal.capture_pane(lead, ansi=True))
            assert get("issues")["items"] == []
            config["integrations"]["zellij"]["enabled"] = False
            configuration.write_text(json.dumps(config))
            confirm_review("create tasks and implement")
            terminal.until("approval redraws the new placement", lambda:
                           "Headless (Zellij disabled)" in " ".join(capture().split()))
            assert "handoff" not in discovery()
            assert get("issues")["items"] == []
            terminal.write_to_pane(lead, 27)
            terminal.until("review cancelled", lambda: "Headless (Zellij disabled)" not in " ".join(capture().split()))
            assert get("issues")["items"] == []
            type_line(lead, "/plan-approve interactive")
            terminal.until("retired mode is rejected", lambda: "Use /plan-approve without a" in capture())
            report["interactive_dispatch"] = {"retiredModeRejected": True, "cancelledReviewCreatedNoTasks": True,
                                              "frozenPlanResumed": True, "placementChangeRequiredReview": True}
        except Exception:
            try:
                for item in terminal.terminals():
                    (fixture.artifacts / f"pane-{item['id']}.txt").write_text(capture(item["id"]))
            except (subprocess.CalledProcessError, RuntimeError):
                pass  # The unavailable-target case intentionally shuts down the fixture server.
            (fixture.artifacts / "runtime-status.json").write_text(json.dumps(state(), indent=2))
            raise
        finally:
            supervisor.terminate()
            try:
                supervisor.wait(timeout=10)
            except subprocess.TimeoutExpired:
                supervisor.kill()
                supervisor.wait(timeout=5)
            for release in (DispatchProvider.release_first, DispatchProvider.release_reviewer, DispatchProvider.release_second):
                release.set()
