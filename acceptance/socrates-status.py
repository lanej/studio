# /// script
# requires-python = ">=3.11"
# dependencies = ["pyte", "pillow"]
# ///
"""Verify Socrates status and evidence through the native Pi terminal."""
import argparse
import codecs
from contextlib import ExitStack
import faulthandler
import fcntl
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import select
import signal
import sqlite3
import struct
import subprocess
import sys
import tempfile
import termios
from threading import Event, Thread
import time
import uuid

import pyte
from local_provider import tool_delta
from worker_sidebar import check_worker_sidebar, worker_prompt, worker_reply
from PIL import Image, ImageDraw, ImageFont
from socrates_fixture import READ_TOOL, document_read_result, document_revision, message_text


root = Path(__file__).resolve().parents[1]
palette = json.loads((root / "resources/colors.json").read_text())
theme_colors = json.loads((root / "resources/theme.json").read_text())["colors"]
data_change_planning = (root / "resources/socrates/references/data-change-planning.md").read_text()
request_started = Event()
release_response = Event()
guidance_received = Event()
release_reassessment = Event()
provider_errors = []
received_requests = []
beads_project = str(uuid.uuid4())
linked_beads = {}
bead_reads = []
initial_prompt = "Let me inspect this proposal while keeping our conversation open."
# A native Markdown paragraph that fits the full terminal, but wraps in the lead column.
resume_sentence = "The same property evidence feeds both the sidebar and its revision history before the two results are compared."
review_sentence = "Changing one requirement should update the assessments that depend on it and preserve the evidence for the other properties."
linked_sentence = "The handoff check can start once the lead sidebar is complete and its linked dependency has closed."
wide_columns, wide_rows = 128, 34
synchronized_output = 2026 << 5  # pyte stores DEC private modes in the shifted namespace.
resolve_prompt = "Check that revising R1 updates the affected evidence. Keep all four beads local."
review_ready = "The specification is ready to freeze. Review the four beads and their dependencies before handoff."
scope_gap = "The lead and its dock share a draft. Decide whether another session sees those changes."
risk_gap = "Results are tagged by project. Verify a delayed poll cannot update a different session."
verification_gap = "Question and resume are covered. Check how revising R1 affects the evidence."
harmony_gap = "The dock and inspector read the same draft. Confirm they flag the same property after a revision."
ownership_prompt = "Let's settle who owns assessment freshness when an operator edits a requirement."
ownership_question = "Which component owns assessment freshness after a requirement changes?"
ownership_answer = "The discovery store"
ownership_criterion = "After a requirement changes, reopening the sidebar shows the revised evidence recorded by the discovery store."
release_diagram = Event()
csv_diagram_seen = Event()
csv_recap_seen = Event()
csv_context = "Preview and Apply both need CSV diagnostics."
csv_question = "Which component should validate the inventory CSV?"
csv_owner = "Shared validator"
csv_start = "Fullscreen CSV fixture ready."
csv_alternative = "Separate validators with independently maintained rules"
csv_rationale = "Preview can stay read-only while Apply tightens its checks."
csv_rationale_markdown = csv_rationale.replace("read-only", "**read-only**")
csv_diagram = "Warehouse CSV import"
csv_brief = "Plan a read-only warehouse CSV preview. Invalid or changed input must block Apply. Keep the work local."
csv_complete = csv_brief + " Preview and Apply must share one validator."
csv_acceptance = "Preview and Apply report the same row errors. An invalid or changed CSV writes zero rows."
csv_ready = "The CSV import draft is ready for review."
csv_complete_ready = "The complete brief produced a four-task CSV plan."
csv_finished = "The CSV import specification is frozen."
csv_action = "Choose the validation owner."
automatic_continue = "Continue the saved Socrates discovery automatically."
csv_plan = {
    "summary": "Add warehouse CSV preflight",
    "tasks": [
        {"key": "validate", "title": "Share CSV validation", "description": "Return common row diagnostics.",
         "acceptance": "Both entrypoints return identical row errors.", "requirements": ["R1"]},
        {"key": "preview", "title": "Show import preview", "description": "Show changes without writing.",
         "acceptance": "Preview reports changes and writes zero rows.", "requirements": ["R1"], "blockedBy": ["validate"]},
        {"key": "apply", "title": "Guard Apply", "description": "Check that input matches the preview.",
         "acceptance": "Invalid or changed input writes zero rows.", "requirements": ["R1"], "blockedBy": ["validate"]},
        {"key": "verify", "title": "Verify the import", "description": "Exercise both entrypoints.",
         "acceptance": csv_acceptance, "requirements": ["R1"], "blockedBy": ["preview", "apply"]},
    ],
}


def csv_turn(request, last, draft):
    call = last.get("tool_call_id", "")
    text = message_text(last)
    resuming_automatically = text.startswith(automatic_continue)
    if (last["role"] == "user" and not resuming_automatically) or call == "csv-question":
        if text.startswith("The operator froze"):
            return {"role": "assistant", "content": csv_finished}
        if text.startswith("Resume Socrates discovery") and "recorded operator answer" not in text:
            raise AssertionError("The saved CSV question must reopen before the model resumes")
        if call == "csv-question" and text.startswith("Question remains open"):
            return {"role": "assistant", "content": "The CSV question is still open."}
        pending = text == csv_brief
        resumed = "Resume Socrates discovery using the recorded operator answer." in text
        if resumed:
            assert f"Operator answer · {csv_owner}" in "\n".join(
                message_text(message) for message in request["messages"])
        elif call == "csv-question":
            assert text == f"Operator answer for D1: {csv_owner}", text
        else:
            assert text in (csv_brief, csv_complete), text
        decisions = [
            {"id": "D1", "decision": "Pick the validation owner" if pending else "Use one shared validator",
             "basis": "observed" if pending else "decided",
             "evidence": text if text in (csv_brief, csv_complete) else csv_owner,
             "disposition": "open" if pending else "resolved", "uncertainty": csv_question if pending else "None"},
            {"id": "D2", "decision": "Keep the proposal local.", "basis": "decided",
             "evidence": csv_brief, "disposition": "resolved", "uncertainty": "None"},
        ]
        assessments = [
            {"propertyId": item["propertyId"], "status": "satisfied",
             "reason": "The brief and `R1` define **read-only preview** and guarded apply."}
            for item in draft["coverage"]["assessments"]
        ]
        if pending:
            for item in assessments:
                key = item["propertyId"]
                if key in {"scope", "risk"}:
                    item.update(status="open" if key == "scope" else "partial", nextAction=csv_action,
                                reason=("Choose where the entrypoints share validation." if key == "scope"
                                        else "Separate validators could disagree on row errors."))
                if key in {"verification", "harmony"}:
                    item.update(status="partial", reason="Check identical row errors.")
        candidate = {
            "objective": "Let operators review inventory changes.",
            "scope": ["Preview and guarded Apply for warehouse CSV files."],
            "requirements": [{"id": "R1", "outcome": "Preview and apply the reviewed CSV.",
                              "acceptance": "Preview writes zero rows." if pending else csv_acceptance}],
            "decisions": decisions, "blockingQuestions": [csv_question] if pending else [],
            "deliveryPolicy": {"decisionId": "D2", "pullRequests": "none"},
            "coverage": {"domains": [], "assessments": assessments, **({"focus": "scope"} if pending else {})},
        }
        return candidate_delta(request, "csv-open" if pending else "csv-settle",
                               "draft_socrates_specification", candidate, creating=pending or text == csv_complete)
    if call == "csv-open":
        assert "Draft saved" in text, text
        return {"role": "assistant", "content": "The validation ownership decision needs input."}
    if resuming_automatically:
        assert csv_question in text, text
        return tool_delta("csv-diagram", "show_diagram", {
            "title": csv_diagram, "systemId": "import", "view": "container",
            "nodes": [
                {"id": "import", "kind": "system", "label": "Inventory import", "detail": "Warehouse CSVs"},
                {"id": "preview", "kind": "container", "label": "Preview", "detail": "Shows changes"},
                {"id": "apply", "kind": "container", "label": "Apply", "detail": "Updates inventory"},
                {"id": "validate", "kind": "container", "label": csv_owner, "detail": "Checks CSV rows"},
            ],
            "edges": [{"from": key, "to": "validate", "label": "Gets row diagnostics"} for key in ("preview", "apply")],
        })
    if call == "csv-diagram":
        assert text == "Diagram shown." and csv_diagram_seen.wait(20), text
        return tool_delta("csv-question", "ask_user_question", {
            "decisionId": "D1", "question": csv_question, "context": csv_context,
            "recommendation": {"option": csv_alternative, "rationale": csv_rationale_markdown},
            "options": [
                {"label": csv_owner, "description": "Use **one validation rule set**.",
                 "tradeoffs": {"benefits": [{"text": "Same row errors.", "weight": 3},
                                               {"text": "One fixture set.", "weight": 2}],
                               "costs": [{"text": "Coupled fixes.", "weight": 2},
                                         {"text": "Shared release timing.", "weight": 1}],
                               "condition": "Rules align."}},
                {"label": csv_alternative,
                 "description": ("**Give each path its own policy.**\n\n"
                                 "- **Preview** reports problems without writing warehouse records.\n"
                                 "- **Apply** enforces the stricter rules needed for an inventory update.\n\n"
                                 "Keep independent fixtures for rule changes. Review both before rollout."),
                 "tradeoffs": {"benefits": [{"text": "Preview and Apply can change their rules independently as each path evolves.",
                                             "weight": 1}],
                               "costs": [{"text": "Rules may drift.", "weight": 3}]}},
            ],
        })
    if call == "csv-settle":
        assert "Properties satisfied" in text, text
        if not any(message_text(message) == csv_complete for message in request["messages"]):
            assert csv_recap_seen.wait(20), "The saved-answer recap was not visible"
        return candidate_delta(request, "csv-plan", "draft_implementation_plan", {
            **csv_plan, "tasks": [{**task, "assignment": {"capability": "standard", "reasoning": "off"}}
                                  for task in csv_plan["tasks"]],
        }, creating=True)
    if call == "csv-plan":
        assert "Draft saved" in text, text
        return candidate_delta(request, "csv-assess-plan", "draft_socrates_specification",
                               {"coverage": {"assessments": []}})
    assert call == "csv-assess-plan" and "Properties satisfied" in text, last
    history = [message_text(message) for message in request["messages"] if message["role"] == "user"]
    return {"role": "assistant", "content": csv_complete_ready if csv_complete in history else csv_ready}


def ownership_turn(request, draft):
    """Model a decision-driven C4 turn against the native discovery tools."""
    messages = request["messages"]
    last = messages[-3] if document_read_result(messages) is not None else messages[-1]
    call = last.get("tool_call_id")
    if last["role"] == "user" or call == "ask-owner":
        resolved = call == "ask-owner"
        if resolved:
            assert message_text(last) == f"Operator answer for D1: {ownership_answer}", last
        else:
            system = "\n".join(message_text(m) for m in request["messages"] if m["role"] == "system")
            host = system.split("# Pi host adapter", 1)[1]
            assert all(term in host for term in ("C4", "ownership", "Mermaid", "sequence diagram", "ask_user_question")), host
        decision = {**draft["decisions"][0], "decision": "Choose the owner of assessment freshness",
                    "disposition": "resolved" if resolved else "open", "basis": "decided" if resolved else "observed",
                    "evidence": ownership_answer if resolved else "The operator asked to settle ownership.",
                    "uncertainty": "None" if resolved else ownership_question}
        scope = {"propertyId": "scope", "status": "satisfied" if resolved else "open",
                 "reason": ownership_answer if resolved else ownership_question}
        assessments = [
            scope if item["propertyId"] == "scope" else item for item in draft["coverage"]["assessments"]
        ]
        if resolved:
            assessments = [scope, {"propertyId": "verification", "status": "partial",
                                   "reason": "R1 specifies the discovery store as the source. Exercise reopening the sidebar."}]
        coverage = {**draft["coverage"], "focus": "verification" if resolved else "scope", "assessments": assessments}
        return candidate_delta(request, "record-owner" if resolved else "draft-ownership", "draft_socrates_specification", {
            **draft, "decisions": [decision], "blockingQuestions": [] if resolved else [ownership_question],
            "requirements": [{"id": "R1", "outcome": "Keep assessment freshness consistent",
                              "acceptance": ownership_criterion if resolved else "Reopen the sidebar after a requirement changes."}],
            "coverage": coverage,
        }, creating=not resolved)
    if call == "draft-ownership":
        assert "Draft saved" in message_text(last), last
        return tool_delta("ownership-diagram", "show_diagram", {
            "title": "Assessment ownership", "systemId": "studio", "view": "container",
            "nodes": [
                {"id": "studio", "kind": "system", "label": "Studio", "detail": "Develops a specification with the operator."},
                {"id": "lead", "kind": "container", "label": "Lead console", "detail": "Captures requirement edits."},
                {"id": "store", "kind": "container", "label": "Discovery store", "detail": "Persists the current draft."},
                {"id": "sidebar", "kind": "container", "label": "Status sidebar", "detail": "Displays the current assessments."},
            ],
            "edges": [{"from": "lead", "to": "store", "label": "Saves revisions"},
                      {"from": "sidebar", "to": "store", "label": "Reads assessments"}],
        })
    if call == "ownership-diagram":
        assert message_text(last) == "Diagram shown.", last
        assert release_diagram.wait(20), "Native diagram was not visible"
        return tool_delta("ask-owner", "ask_user_question", {
            "decisionId": "D1", "question": ownership_question,
            "options": [{"label": ownership_answer, "description": "Persist freshness once for every view."},
                        {"label": "Each view", "description": "Determine freshness every time a view opens."}],
        })
    assert call == "record-owner" and "Draft saved" in message_text(last), last
    return {"role": "assistant", "content": "The ownership decision is recorded."}


def candidate_delta(request, call_id, name, draft, *, creating=False):
    """Read the live document before constructing each seeded candidate."""
    reading = document_read_result(request["messages"])
    if reading is None:
        return tool_delta(f"read-{call_id}", READ_TOOL, {})
    kind = "specification" if name == "draft_socrates_specification" else "plan"
    revision = document_revision(reading, kind)
    if creating:
        assert revision is None, f"The new {kind} document already exists"
        return tool_delta(call_id, name, draft)
    assert revision is not None, f"The seeded {kind} document disappeared"
    return tool_delta(call_id, name, {**draft, "expectedRevision": revision})


class FixtureServer(ThreadingHTTPServer):
    # The worker sidebar requests every linked bead in parallel.
    request_queue_size = 32


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_GET(self):
        bead_reads.append(self.path)
        if self.headers.get('Bd-Project-Id') != beads_project:
            self.send_error(403)
            return
        if self.path == '/v0/beads/context':
            value = {'project_id': beads_project, 'backend': 'dolt', 'dolt_mode': 'server',
                     'capabilities': ['project.enforce', 'issues.get', 'issues.create', 'issues.update']}
        elif self.path.partition('?')[0] == '/v0/beads/issues':
            value = {'items': list(linked_beads.values()), 'has_more': False}
        elif self.path.partition('?')[0] == '/v0/beads/dependencies':
            value = {'items': [], 'missing': []}
        elif self.path.startswith('/v0/beads/issues/') and self.path.rsplit('/', 1)[1] in linked_beads:
            value = linked_beads[self.path.rsplit('/', 1)[1]]
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(json.dumps(value).encode())

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        received_requests.append(request)
        system = "\n".join(
            str(message.get("content", ""))
            for message in request["messages"]
            if message["role"] == "system"
        )
        user_messages = [str(m.get("content", "")) for m in request["messages"] if m["role"] == "user"]
        resumed_answer = any("recorded operator answer" in message for message in user_messages[-1:])
        if resumed_answer:
            if "Harmony" not in system:
                provider_errors.append("Native lead did not load Socrates guidance")
            if data_change_planning not in system:
                provider_errors.append("Native lead did not deliver the bundled data and interface guidance")
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        if resumed_answer:
            request_started.set()
            if not release_response.wait(20):
                provider_errors.append("Native response was not released")
        linked_review = any('progress of the linked work' in message for message in user_messages[-1:])
        resuming = any("Resume Socrates discovery" in message for message in user_messages[-1:])
        reply = ("The answer is recorded. The draft is unchanged." if resumed_answer
                 else f"""The remaining blocker is handoff verification.

The evidence for R1 is recorded. Work on the lead sidebar is underway.

{linked_sentence}

The blocked bead can run after the sidebar produces its accepted result.""" if linked_review
                 else f"""The proposal preserves the evidence used to assess each specification revision.

{resume_sentence}

How should we verify which assessments change when the operator revises a requirement?""" if resuming
                 else f"""Verification is partial. We can save a question and resume it. We still need to exercise a change to the underlying requirement.

{review_sentence}

Harmony depends on the same check. After the revision, the sidebar and inspector should flag the same property.

Should the native test change R1 and check both views?""")
        delta = {"role": "assistant", "content": reply}
        if user_messages and worker_prompt in user_messages[-1]:
            delta = {"role": "assistant", "content": worker_reply}
        # Continue the same scripted action after its native document read.
        messages = request["messages"]
        last = messages[-3] if document_read_result(messages) is not None else messages[-1]
        using_csv = any(f"Selected discovery · CSV {kind}" in system for kind in ("guided", "complete"))
        if using_csv and (
            last.get("tool_call_id", "").startswith("csv-") or
            (last["role"] == "user" and (message_text(last) in (csv_brief, csv_complete) or
             message_text(last).startswith(("Resume Socrates discovery", "The operator froze", automatic_continue))))
        ):
            delta = csv_turn(request, last, self.server.ready_draft)
        elif message_text(last).startswith(automatic_continue):
            delta = {"role": "assistant", "content": "Checked the saved discovery for remaining gaps."}
        elif user_messages and ownership_prompt in user_messages[-1]:
            delta = ownership_turn(request, self.server.in_progress_draft)
        elif user_messages and "Explain which properties remain open" in user_messages[-1]:
            if last["role"] == "user":
                guidance_received.set()
                if not release_reassessment.wait(20):
                    provider_errors.append("The property reassessment was not released")
                delta = candidate_delta(request, "review-open-properties", "draft_socrates_specification",
                                   {"coverage": {"domains": [], "assessments": []}})
            elif last.get("tool_call_id") == "review-open-properties" and "Draft saved" not in str(last["content"]):
                provider_errors.append(str(last["content"]))
        elif user_messages and resolve_prompt in user_messages[-1]:
            if last["role"] == "user":
                draft = self.server.ready_draft
                revised = [item for item in draft["coverage"]["assessments"]
                           if item["propertyId"] in {"scope", "risk", "verification", "harmony"}]
                delta = candidate_delta(request, "close-properties", "draft_socrates_specification",
                                   {**draft, "coverage": {**draft["coverage"], "assessments": revised}})
            elif last.get("tool_call_id") == "close-properties":
                if "Properties satisfied" not in str(last["content"]):
                    provider_errors.append(str(last["content"]))
                draft = self.server.graph_draft
                delta = candidate_delta(request, "confirm-graph", "draft_implementation_plan", {
                    **draft,
                    "tasks": [{**task, "assignment": {"capability": "standard", "reasoning": "off"}}
                              for task in draft["tasks"]],
                })
            elif last.get("tool_call_id") == "confirm-graph":
                if "draft_socrates_specification" not in message_text(last):
                    provider_errors.append(str(last["content"]))
                readiness = {"propertyId": "execution-readiness", "status": "satisfied",
                             "reason": "All four reviewed beads use local integration and link to R1."}
                delta = candidate_delta(request, "assess-final-graph", "draft_socrates_specification",
                                   {"coverage": {"domains": [], "assessments": [readiness]}})
            elif last.get("tool_call_id") == "assess-final-graph":
                if "Properties satisfied" not in str(last["content"]):
                    provider_errors.append(str(last["content"]))
                delta = {"role": "assistant", "content": review_ready}
        result = {
            "id": "socrates-status-fixture",
            "object": "chat.completion.chunk",
            "created": 1,
            "model": "tiny",
            "choices": [{
                "index": 0,
                "delta": delta,
                "finish_reason": "tool_calls" if "tool_calls" in delta else "stop",
            }],
        }
        self.wfile.write(("data: " + json.dumps(result) + "\n\ndata: [DONE]\n\n").encode())


class Terminal:
    def __init__(self, project, env, output, session, mode="fullscreen", columns=wide_columns, rows=wide_rows, model="fixture/tiny", *, launcher=None):
        # Bound each terminal scenario so slow earlier sessions do not consume its watchdog.
        faulthandler.dump_traceback_later(120, exit=bool(os.environ.get("CI")))
        print(f"Starting the {mode} lead in a {columns}×{rows} terminal", flush=True)
        self.output = output
        self.master, slave = os.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
        self.process = subprocess.Popen(
            [str(launcher or root / "scripts/studio"), "lead", "--", "--offline", "--no-mcp", "--model", model, "--tui-mode", mode, "--session", session],
            env=env, cwd=project, stdin=slave, stdout=slave, stderr=slave, start_new_session=True,
        )
        os.close(slave)
        os.set_blocking(self.master, False)
        self.screen = pyte.Screen(columns, rows)
        self.stream = pyte.Stream(self.screen)
        self.decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self.raw = bytearray()

    def pump(self, seconds=0.05):
        until = time.monotonic() + seconds
        while time.monotonic() < until:
            if select.select([self.master], [], [], min(0.05, max(0, until - time.monotonic())))[0]:
                try:
                    chunk = os.read(self.master, 65536)
                    if not chunk:
                        return
                    self.raw.extend(chunk)
                    self.stream.feed(self.decoder.decode(chunk))
                except BlockingIOError:
                    continue
                except OSError:
                    break

    def text(self):
        return "\n".join(self.screen.display)

    def wait(self, predicate, description, timeout=8):
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            self.pump()
            if synchronized_output not in self.screen.mode and predicate():
                return
            if self.process.poll() is not None:
                break
        self.capture("failure")
        raise AssertionError(f"{description}\n{self.text()}")

    def contains(self, text):
        self.wait(lambda: text in " ".join(self.text().split()), f"Missing {text!r}")

    def send(self, text):
        data = text.encode()
        deadline = time.monotonic() + 8
        while data:
            if time.monotonic() >= deadline:
                raise TimeoutError(f"The lead stopped reading terminal input\n{self.text()}")
            try:
                data = data[os.write(self.master, data):]
            except BlockingIOError:
                self.pump()
        self.pump()

    def keys(self, keys):
        for key in keys:
            self.send(key)

    def inspector_lines(self):
        """Read the command-area frame without the transcript or right rail."""
        frame = self.find_attached_frame()
        if frame is None:
            return []
        top, bottom, left, right = frame
        return [row[left + 1:right] for row in self.screen.display[top + 1:bottom]]

    def select_inspector_action(self, label):
        """Wait for each Tab to render before advancing the selected inspector action."""
        def selected():
            for line in self.inspector_lines():
                detail = line.rpartition("│")[2]
                if detail.strip().startswith("› "):
                    return detail.strip().removeprefix("› ")
            return None

        for _ in range(32):
            previous = selected()
            if previous is not None and previous.startswith(label):
                return
            self.send("\t")
            self.wait(lambda: selected() not in (previous, None), "Tab did not advance the inspector action")
        raise AssertionError(f"Missing inspector action {label!r}\n{self.text()}")

    def find_attached_frame(self, title=None):
        lines = self.screen.display
        for top in range(len(lines) - 1, -1, -1):
            header = lines[top]
            if not header.startswith("╭") or "╮" not in header or (title and title not in header):
                continue
            right = header.index("╮")
            for bottom, row in enumerate(lines[top + 1:], top + 1):
                if row.startswith("╰") and row[right] == "╯":
                    return top, bottom, 0, right
                if not row.startswith("│"):
                    break
        return None

    def framed_pane(self, title=None):
        frame = self.find_attached_frame(title)
        assert frame is not None, self.text()
        return frame

    def assert_styled_text(self, text, *, fg=None, bg=None, bold=None, lines=None):
        """Check real SGR colors on text before the PNG renderer supplies terminal defaults."""
        colors = {**palette["roles"], **theme_colors}
        expected_fg = None if fg is None else colors[fg].lstrip("#").lower()
        expected_bg = None if bg is None else colors[bg].lstrip("#").lower()
        for y in range(self.screen.lines) if lines is None else lines:
            line = self.screen.display[y]
            x = line.find(text)
            while x >= 0:
                cells = [self.screen.buffer[y][col] for col in range(x, x + len(text))]
                if all((expected_fg is None or c.fg.lower() == expected_fg)
                       and (expected_bg is None or c.bg.lower() == expected_bg)
                       and (bold is None or c.bold == bold) for c in cells):
                    return
                x = line.find(text, x + 1)
        raise AssertionError(f"Missing {text!r} with fg={fg} bg={bg} bold={bold}\n{self.text()}")

    def worker_frame(self, title):
        """Find the full-width, attached frame in the chat column and check its live border cells."""
        rail = self.rail_start()
        width = self.screen.columns
        if rail is not None:
            title_row = next(line for line in self.screen.display if line[rail:].startswith("Specification"))
            width = title_row.rindex("│", 0, rail)
        rows = [line[:width] for line in self.screen.display]
        header = next(i for i, row in enumerate(rows)
                      if title in row and row.startswith("╭") and row.endswith("╮"))
        footer = next(i for i in range(header + 1, len(rows)) if rows[i].startswith("╰"))
        assert rows[footer].endswith("╯"), self.text()
        assert all(row.startswith("│") and row.endswith("│") for row in rows[header + 1:footer]), self.text()
        for y in (header, footer):
            for corner in (rows[y][0], rows[y][-1]):
                self.assert_styled_text(corner, fg="border", lines=[y])
        return rows, header, footer

    def answer_drawer(self, question, draft=None):
        """The response owns its own framed rows in the chat column, above the lead editor."""
        rows, header, footer = self.worker_frame("Worker question")
        assert header > 0 and any(line.strip() for line in rows[:header]), self.text()
        assert all("Brief & acceptance" not in row and "↗ Answer operator decision" not in row
                   for row in rows), self.text()
        body = " ".join(row[1:-1] for row in rows[header + 1:footer])
        assert question in " ".join(body.split()), self.text()
        if draft is not None:
            assert rows[footer + 1].startswith("─"), self.text()
            assert " ".join(" ".join(rows[footer + 2:]).split()).startswith(draft), self.text()
        self.assert_styled_text("Worker question", fg="status.warning", bg="surface.raised", bold=True, lines=[header])
        for hint in ("Enter submit", "Shift+Enter newline", "Esc cancel"):
            self.assert_styled_text(hint, fg="muted", bg="surface.raised", lines=[footer])
        return header, footer

    def inspector_contains(self, text):
        self.wait(lambda: text in " ".join(" ".join(self.inspector_lines()).split()), f"Missing {text!r} in the inspector")

    def attached_inspector(self, title, footer=None):
        top, bottom, left, right = self.framed_pane(title)
        lines = [line[left + 1:right] for line in self.screen.display[top:bottom + 1]]
        footers = (footer,) if footer else ("Esc close", "? keys")
        assert any(hint in lines[-2] for hint in footers), self.text()
        assert all(line[left] == "│" and line[right] == "│"
                   for line in self.screen.display[top + 1:bottom]), self.text()
        self.assert_styled_text("╭", fg="border", lines=[top])
        self.assert_styled_text("╰", fg="border", lines=[bottom])
        return lines

    def board_rows(self):
        rows = []
        for line in self.inspector_lines():
            if line.strip() == "? keys":
                return rows
            rows.append(line.split("│"))
        return []

    @staticmethod
    def row_label(cell):
        mark, _, text = cell.strip().removeprefix("› ").partition(" ")
        if len(mark) == 1 and not mark.isalnum():
            # Properties, tasks and foldable groups start with one status or disclosure glyph.
            return text.partition("  ")[0].strip().removesuffix(" ◆")
        return None

    def board_selection(self):
        rows = self.board_rows()
        for y, cells in enumerate(rows):
            for column, cell in enumerate(cells):
                if cell.lstrip().startswith("› ") and (label := self.row_label(cell)) is not None:
                    return y, column, label
        return None

    def wait_for_selection(self, label):
        self.wait(lambda: (selected := self.board_selection()) is not None and label == selected[2],
                  f"The inspector did not restore its selection to {label!r}")

    def select_row(self, label):
        """Walk to a visible row, waiting for the selection to move after each key."""
        def positions():
            selected = self.board_selection()
            if selected is not None:
                y, column, _ = selected
                for target, cells in enumerate(self.board_rows()):
                    if column < len(cells):
                        observed = self.row_label(cells[column])
                        # Task rows append their delivery label after the title.
                        if observed == label or (observed is not None and observed.startswith(label + " · ")):
                            return y, target
            return None

        self.wait(lambda: positions() is not None, f"Missing {label!r} in the active inspector column")
        for _ in range(self.screen.lines):
            y, target = positions()
            if y == target:
                return
            before = self.board_selection()
            self.send("j" if y < target else "k")
            self.wait(lambda: positions() is not None and self.board_selection() != before,
                      f"The selection did not move toward {label!r}")
        raise AssertionError(f"Could not focus {label!r}\n{self.text()}")

    def close_detail(self):
        # A standalone escape is parsed asynchronously. Wait for the board
        # before sending another key, which could otherwise become an Alt chord.
        self.contains("Esc back")
        self.send("\x1b")
        self.wait(lambda: any(line.strip() == "? keys" for line in self.inspector_lines()),
                  "Escape did not return from the evidence detail to the board")

    def rail_start(self):
        """Find both stacked section titles on the right, ignoring chat and inspector text."""
        lines = self.screen.display
        for y, line in enumerate(lines):
            x = line.find("Specification", self.screen.columns // 2)
            if x < 0:
                continue
            if any(abs(next_line.find("Implementation", self.screen.columns // 2) - x) <= 1 for next_line in lines[y + 1:]):
                return x
        return None

    def rail_text(self):
        start = self.rail_start()
        if start is None:
            return ""
        return "\n".join(line[start:] for line in self.screen.display)

    def wait_for_rail(self):
        self.wait(lambda: self.rail_start() is not None, "The native console did not show a right status column")

    def check_property_focus(self):
        """Read the wrapped rationales in the rail itself, with the editor still present."""
        self.wait_for_rail()
        def property_text():
            return " ".join(self.rail_text().partition("Implementation")[0].split())
        self.wait(lambda: verification_gap in property_text() and "Harmony" in property_text(),
                  "The rail omitted the verification gap before the plan was ready")
        if self.screen.columns == wide_columns:
            self.wait(lambda: all(gap in property_text() for gap in (scope_gap, risk_gap, harmony_gap)),
                      "The wide rail did not render each property rationale")
            start = self.rail_start()
            self.assert_rail_mark("Scope", "○", "status.error")
            self.assert_rail_mark("Verification", "◐", "status.warning")
            self.assert_foreground("Satisfied 9", "status.success", start)
            self.assert_foreground("Question and resume are", "text.muted", start)
        rail = self.rail_text()
        spec, _, plan = rail.partition("Implementation")
        assert spec.count("\n") > len([line for line in plan.splitlines() if line.strip()]), rail
        assert "Proposed beads" not in plan, rail
        assert "Draft" in plan.splitlines()[0], rail
        if self.screen.columns == wide_columns:
            self.check_dependency_graph()
            assert "/plan" not in plan, rail
        else:
            # One row can remain if the next task and its connector need two.
            assert any(line.strip().endswith("/plan") for line in plan.splitlines()[-2:]), rail
            assert "Review changes in the dock" not in plan, rail
        self.assert_background("Specification", "surface.raised", start=self.rail_start())
        self.assert_background("Verification", "surface.raised", start=self.rail_start())

    def assert_background(self, text, role, start=0):
        for y, line in enumerate(self.screen.display):
            x = line.find(text, start)
            if x >= 0 and self.screen.buffer[y][x].bg.upper() == palette["roles"][role].lstrip("#").upper():
                return
        raise AssertionError(f"Missing {role} behind {text!r}\n{self.text()}")

    def assert_foreground(self, text, role, start=0):
        expected = palette["roles"][role].lstrip("#").upper()
        for y, line in enumerate(self.screen.display):
            x = line.find(text, start)
            if x >= 0 and all(self.screen.buffer[y][x+i].fg.upper() == expected
                              for i, char in enumerate(text) if not char.isspace()):
                return
        raise AssertionError(f"Missing {role} on {text!r}\n{self.text()}")

    def check_dependency_graph(self):
        path = ("Record property evidence", "├─╮", "Keep the lead available",
                "Keep assessment history", "├─╯", "Review changes in the dock")
        def rendered_graph():
            # A summary can contain a task title before that node row is painted.
            remaining = self.rail_text().partition("Implementation")[2]
            for part in path:
                _, found, remaining = remaining.partition(part)
                if not found:
                    return False
            return True

        self.wait(rendered_graph,
                  "The Implementation sidebar did not draw the complete fork and join")
        rail = self.rail_text().partition("Implementation")[2]
        cursor = 0
        for part in path:
            found = rail.find(part, cursor)
            assert found >= 0, rail
            cursor = found + len(part)
        assert "Wave 1" not in rail and "Wave 2" not in rail, rail

    def wait_for_session(self):
        # Wait until both the restored transcript and its status widget are visible.
        self.contains(initial_prompt)
        self.wait_for_rail()

    def check_lead_wrap(self, sentence):
        """Prove every word remains visible and that the lead itself received a smaller width."""
        def wrapped_frame():
            # A PTY read can end between the two section headers during a repaint.
            x = self.rail_start()
            if x is None:
                return False
            lead = " ".join(line[:x].rstrip(" │┃") for line in self.screen.display)
            return sentence in " ".join(lead.split())

        self.wait(wrapped_frame,
                  f"The lead clipped or covered part of {sentence!r}")
        x = self.rail_start()
        assert not any(sentence in line[:x] for line in self.screen.display), f"Lead did not wrap at the rail\n{self.text()}"

    def assert_rail_mark(self, title, mark, tone):
        """The full title follows its own colored glyph in the passive rail."""
        start = self.rail_start()
        assert start is not None, self.text()
        for y, line in enumerate(self.screen.display):
            rail = line[start:]
            if title not in rail:
                continue
            before, _, after = rail.partition(title)
            x = before.rfind(mark)
            tail = after.strip().removeprefix("◆").strip()
            if x >= 0 and (not tail or tail.startswith((":", "·"))):
                assert self.screen.buffer[y][start + x].fg.upper() == palette["roles"][tone].lstrip("#"), rail
                return
        raise AssertionError(f"Missing colored {mark} and full title {title!r} in the passive rail\n{self.rail_text()}")

    def assert_mark(self, label, mark, tone):
        for y, line in enumerate(self.screen.display):
            if label not in line:
                continue
            x = line.rfind(mark, 0, line.index(label))
            if x != -1 and self.screen.buffer[y][x].fg.upper() == palette["roles"][tone].lstrip("#"):
                return
        raise AssertionError(f"Missing {tone} {mark} before {label!r}\n{self.text()}")

    def resize(self, columns, rows):
        self.screen.resize(lines=rows, columns=columns)
        fcntl.ioctl(self.master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
        os.killpg(self.process.pid, signal.SIGWINCH)
        self.pump(0.3)

    def capture(self, name, *, rail_image=None):
        if self.output is None:
            return
        self.output.mkdir(parents=True, exist_ok=True)
        fonts = [
            ("/System/Library/Fonts/Menlo.ttc", "/System/Library/Fonts/Menlo.ttc", 1),
            ("/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf", 0),
            ("/usr/share/fonts/truetype/liberation2/LiberationMono-Regular.ttf", "/usr/share/fonts/truetype/liberation2/LiberationMono-Bold.ttf", 0),
        ]
        font = bold = ImageFont.load_default()
        for regular_path, bold_path, bold_index in fonts:
            if Path(regular_path).is_file():
                font = ImageFont.truetype(regular_path, 16)
                bold = ImageFont.truetype(bold_path, 16, index=bold_index) if Path(bold_path).is_file() else font
                break
        braille_path = Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf")
        braille = ImageFont.truetype(str(braille_path), 16) if braille_path.is_file() else font
        aperture = ImageFont.truetype(str(root / "acceptance/fixtures/aperture.ttf"), 16)
        cell_width, cell_height = 10, 21
        # Retain the complete native console so both docks and explicitly opened overlays can be judged in context.
        first, last = 0, self.screen.lines
        image = Image.new("RGB", (self.screen.columns * cell_width, (last - first) * cell_height), palette["roles"]["surface"])
        draw = ImageDraw.Draw(image)
        ansi = ["black", "red", "green", "brown", "blue", "magenta", "cyan", "white"]

        def color(value, fallback):
            if value == "default":
                return palette["roles"][fallback]
            if value in ansi:
                return palette["ansi"][ansi.index(value)]
            return "#" + value if len(value) == 6 else palette["roles"][fallback]

        for y in range(first, last):
            for x in range(self.screen.columns):
                cell = self.screen.buffer[y][x]
                fg, bg = color(cell.fg, "text"), color(cell.bg, "surface")
                if cell.reverse:
                    fg, bg = bg, fg
                top = (y - first) * cell_height
                draw.rectangle((x * cell_width, top, (x + 1) * cell_width, top + cell_height), fill=bg)
                glyph_font = bold if cell.bold else font
                if cell.data == "\U000f0104":
                    glyph_font = aperture
                elif len(cell.data) == 1 and "\u2800" <= cell.data <= "\u28ff":
                    glyph_font = braille
                draw.text((x * cell_width, top), cell.data, font=glyph_font, fill=fg)
        image.save(self.output / f"{name}-{self.screen.columns}.png")
        if rail_image:
            start = self.rail_start()
            assert start is not None, self.text()
            divider = self.screen.display[0].rfind("│", 0, start)
            assert divider >= 0, self.text()
            image.crop((divider * cell_width, 0, image.width, image.height)).save(self.output / rail_image)
        (self.output / f"{name}-{self.screen.columns}.txt").write_text(self.text() + "\n")
        (self.output / f"{name}-{self.screen.columns}.ansi").write_bytes(self.raw)

    def close(self):
        print("Closing the lead terminal", flush=True)
        # Darwin drains pending terminal output when the last slave closes. The
        # test has stopped reading, so hang up the master before waiting for Pi.
        os.close(self.master)
        try:
            os.killpg(self.process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            self.process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(self.process.pid, signal.SIGKILL)
            self.process.wait(timeout=5)


def seed(project, env, source_url):
    source = f"""
import {{ Discoveries }} from {json.dumps(str(root / 'discovery/store.ts'))};
import {{ SpecStatus }} from {json.dumps(str(root / 'socrates/spec.ts'))};
import {{ coverageToken, specificationToken }} from {json.dumps(str(root / 'socrates/assessment.ts'))};
import {{ draftSchema,planDigest }} from {json.dumps(str(root / 'planning/plan.ts'))};
import {{ runtimeProjectSchema }} from {json.dumps(str(root / 'config.ts'))};
import {{ SessionManager }} from '@earendil-works/pi-coding-agent';
const store = new Discoveries();
const draft = {{
  objective: 'Make specification readiness visible', scope: ['Socrates status and evidence'],
  requirements: [{{id:'R1', outcome:'Show property assessments', acceptance:'Inspect evidence while preserving question state'}}],
  decisions: [{{id:'D1', decision:'Choose the verification boundary', basis:'observed', evidence:'Operator request', disposition:'open', uncertainty:'Need the narrowest useful check'}}],
  blockingQuestions: [],
  coverage: {{domains:[], focus:'verification', assessments:[
    {{propertyId:'problem-first',status:'satisfied',reason:'The operator cannot see which properties remain unresolved.'}},
    {{propertyId:'clarity',status:'satisfied',reason:'Assessment and activity are separate observations.'}},
    {{propertyId:'verification',status:'partial',reason:{json.dumps(verification_gap)}}},
    {{propertyId:'harmony',status:'open',reason:{json.dumps(harmony_gap)}}}
  ]}}
}};
function create(title, next) {{
  const record=store.create({json.dumps(str(project))}, 'status-fixture', title);
  store.change(record.id,row=>{{
    const specification={{status:SpecStatus.Interrogating,version:1,acceptedRevision:row.revision,draft:next}};
    row.specification={{...specification,coverageRevision:coverageToken(specification)}};
  }});
  return record.id;
}}
const readyDraft={{...draft,
  decisions:[
    {{...draft.decisions[0],disposition:'resolved',basis:'decided',evidence:'The operator chose a native check after revising R1.',uncertainty:'None'}},
    {{id:'D2',decision:'Integrate the reviewed beads locally.',disposition:'resolved',basis:'decided',evidence:'The operator requested local integration for the plan.',uncertainty:'None'}}
  ],
  deliveryPolicy:{{decisionId:'D2',pullRequests:'none'}},
  coverage:{{domains:[], assessments:Object.entries({{
    'problem-first':'The operator needs to see unresolved properties during discovery.',
    interpretation:'The sidebar and inspector present the same stored assessments.',
    clarity:'Open and partial marks distinguish missing evidence from incomplete evidence.',
    scope:'R1 covers the lead sidebar, retained assessments and review in the dock.',
    context:'The lead remains usable while the sidebar shows progress.',
    parsimony:'The sidebar renders the same dependency graph as the plan inspector.',
    success:'Both surfaces identify the unresolved property after a revision.',
    verification:'D1 specifies a native check that revising R1 updates the affected assessments.',
    constraints:'Planning preserves the unsent prompt and performs no Beads operations.',
    stakeholders:'The operator reviews the assessment and approves handoff.',
    risk:'The review checks which stored assessments are affected by a changed requirement.',
    'execution-readiness':'Each bead has a requirement, acceptance criterion and dependency list.',
    harmony:'The same assessment supplies both surfaces and the two graphs show the same dependencies.'
  }}).map(([propertyId,reason])=>({{propertyId,status:'satisfied',reason}}))}}
}};
const gaps=[...draft.coverage.assessments,
  {{propertyId:'scope',status:'open',reason:{json.dumps(scope_gap)}}},
  {{propertyId:'risk',status:'partial',reason:{json.dumps(risk_gap)}}}
];
const inProgress={{...draft,coverage:{{...draft.coverage,assessments:readyDraft.coverage.assessments.map(
  assessment=>gaps.find(gap=>gap.propertyId===assessment.propertyId)??assessment
)}}}};
const covered=create('Status inspection',inProgress);
const breakdown=draftSchema.parse({{summary:'Keep the lead available during handoff.',tasks:[
  {{key:'assess',title:'Record property evidence',description:'Persist the rationale for each assessed property.',acceptance:'Old assessments remain inspectable after a revision.',requirements:['R1'],owns:['socrates/assessment.ts']}},
  {{key:'dock',title:'Keep the lead available',description:'Keep coverage and linked work visible beside the conversation.',acceptance:'Toggling the sidebar preserves the complete unsent prompt.',requirements:['R1'],blockedBy:['assess'],owns:['socrates/presentation.ts']}}
]}});
const question=create('Question in progress',{{...inProgress,blockingQuestions:['Which verification boundary should we use?']}});
store.change(question,row=>{{row.specification.exchange={{prompt:{{decisionId:'D1',question:'Which verification boundary should we use?',options:[{{label:'Focused native check',description:'Exercise the status UI'}},{{label:'Keep investigating',description:'Leave the boundary open'}}]}}}};}});
const {{coverage,...legacyDraft}}=draft;
const legacy=create('Legacy discovery',legacyDraft);
const planOnly=store.create({json.dumps(str(project))},'status-fixture','Standalone work breakdown');
const graphDraft = draftSchema.parse({{...breakdown,tasks:[...breakdown.tasks,
  {{key:'history',title:'Keep assessment history',description:'Retain previous evidence.',acceptance:'Old versions remain readable.',requirements:['R1'],blockedBy:['assess']}},
  {{key:'review',title:'Review changes in the dock',description:'Compare the current and previous assessment.',acceptance:'Both versions can be reviewed in the dock.',requirements:['R1'],blockedBy:['dock','history']}}
]}});
store.change(covered,row=>{{row.leadPlan.draft=graphDraft;row.planSpecificationRevision=specificationToken(row.specification);}});
store.change(planOnly.id,row=>{{row.leadPlan.draft=graphDraft;}});
const approved=create('Specification and linked work', readyDraft);
const activeBreakdown=draftSchema.parse({{...breakdown,tasks:[...breakdown.tasks,{{key:'verify',title:'Verify the handoff',description:'Confirm the evidence at the live boundary.',acceptance:'The selected bead matches the reviewed work.',requirements:['R1'],blockedBy:['dock']}}]}});
const linked=store.change(approved,row=>{{
  row.specification.status=SpecStatus.Frozen; row.specification.approvalAt='2026-11-24T00:00:00Z';
  row.leadPlan.draft=activeBreakdown; row.approved=planDigest(activeBreakdown);
  row.graph=Object.fromEntries(activeBreakdown.tasks.map(task=>[task.key,'bd-'+task.key])); row.graph.root='bd-root';
  const target=runtimeProjectSchema.parse({{root:row.project,source:{{url:{json.dumps(source_url)},projectId:{json.dumps(beads_project)},reviewOnly:true}},base:'main',beadsWorkspace:row.project,beadsDatabase:'fixture'}});
  row.handoff={{operation:crypto.randomUUID(),revision:row.revision,digest:row.approved,phase:'complete',target:{{...target,id:{json.dumps(beads_project)}}}}};
}});
const statuses={{assess:'closed',dock:'in_progress',verify:'blocked'}};
const beads=Object.fromEntries(activeBreakdown.tasks.map(task=>[linked.graph[task.key],{{id:linked.graph[task.key],title:task.title,status:statuses[task.key],revision:'read-only-fixture',metadata:{{'studio.graph':linked.revision,'studio.approval':linked.approved,'studio.task':task}}}}]));
function sessionFor(record) {{
 const manager=SessionManager.create({json.dumps(str(project))});
 manager.appendMessage({{role:'user',content:{json.dumps(initial_prompt)},timestamp:Date.now()}});
 manager.appendCustomEntry('studio:discovery',{{id:record,project:{json.dumps(str(project))}}});
 if (record === planOnly.id) {{
   const call={{type:'toolCall',id:'draft-1',name:'draft_implementation_plan',arguments:graphDraft}};
   const usage={{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}};
   manager.appendMessage({{role:'assistant',content:[call],api:'openai-completions',provider:'fixture',model:'tiny',usage,stopReason:'toolUse',timestamp:Date.now()}});
   manager.appendMessage({{role:'toolResult',toolCallId:call.id,toolName:call.name,content:[{{type:'text',text:'Draft saved.'}}],isError:false,timestamp:Date.now()}});
 }}
 return manager.getSessionFile();
}}
const csvSession = SessionManager.create({json.dumps(str(project))});
csvSession.appendMessage({{role:'user',content:{json.dumps(csv_start)},timestamp:Date.now()}});
console.log(JSON.stringify({{covered,question,legacy,approved,beads,inProgress,readyDraft,graphDraft,session:sessionFor(covered),planOnlySession:sessionFor(planOnly.id),csvSession:csvSession.getSessionFile()}}));store.close();
"""
    result = subprocess.run(["bun", "--no-env-file", "-e", source], env=env, cwd=root, text=True, capture_output=True, check=True, timeout=30)
    return json.loads(result.stdout)


def check_publication_review(terminal_type, project, env, output, source_url):
    # Reuse the registered fixture model under the configured provider.
    agent = Path(env["PI_CODING_AGENT_DIR"])
    env = {**env, "STUDIO_CONFIG": str(Path(env["HOME"]) / "handoff-config.json")}
    models_path = agent / "models.json"
    models = json.loads(models_path.read_text())
    models["providers"]["openai-codex"] = {**models["providers"]["fixture"], "models": [{"id": "local-review"}]}
    models_path.write_text(json.dumps(models))
    model = {"provider": "openai-codex", "model": "local-review", "reasoning": "off"}
    Path(env["STUDIO_CONFIG"]).write_text(json.dumps({
        "profile": {role: model for role in ("lead", "worker", "reviewer", "explorer")},
        "runtime": {"enabled": True, "projects": [{
            "root": str(project), "source": {"url": source_url, "projectId": beads_project},
            "base": "origin/main", "beadsWorkspace": str(project), "beadsDatabase": "fixture",
        }]},
        "integrations": {name: {"enabled": True, "executable": "/usr/bin/false"} for name in ("worktrees", "octo")},
    }))
    source = """
import { applyDeliveryPolicy, handoffDraft } from './discovery/plan.ts';
import { Discoveries } from './discovery/store.ts';
import { coverageToken, specificationToken } from './socrates/assessment.ts';
import { SpecStatus } from './socrates/spec.ts';
import { draftSchema } from './planning/plan.ts';
import { SessionManager } from '@earendil-works/pi-coding-agent';
const project = process.argv[1], store = new Discoveries(), session = SessionManager.create(project);
const discovery = store.create(project, session.getSessionId(), 'Event export and guide');
const policy = {decisionId:'D1',pullRequests:'selected',publish:['json-export','export-guide'],merge:'manual'};
const objective = 'Publish the event exporter and its guide in separate pull requests.';
const draft = {
  objective, scope: ['Event schema, JSON export and documentation.'],
  requirements: [{id:'R1',outcome:'Export events using a documented JSON schema',acceptance:'The CLI and guide share the reviewed event format.'}],
  decisions: [{id:'D1',decision:'Publish the exporter and guide separately; merge after operator review.',basis:'decided',
    evidence:'The operator selected the exporter and guide as publishers.',disposition:'resolved',uncertainty:'None'}],
  blockingQuestions: [], deliveryPolicy: policy,
  coverage: {domains:[],assessments:Object.entries({
    'problem-first':'Operators need a documented export format.',interpretation:'The event schema defines each record.',
    clarity:'The guide includes a validated sample.',scope:'The CLI and guide ship independently.',
    context:'The current command emits plain text.',parsimony:'One schema serves both publications.',
    success:'The sample and CLI output validate.',verification:'Compare a sample export against the schema.',
    constraints:'Exploratory notes stay local.',stakeholders:'The operator reviews each publication.',
    risk:'The shared example detects schema drift.','execution-readiness':'Each bead has an owned path and acceptance criterion.',
    harmony:'Both PRs use the same event schema.',
  }).map(([propertyId,reason])=>({propertyId,status:'satisfied',reason}))},
};
const tasks = [
  ['event-schema','Define the event schema','Define the shared event fields.','The schema defines event ID, type and timestamp.','schema/events.json',[]],
  ['operator-notes','Record exploratory notes','Collect observations from the first export.','The operator can inspect the local notes.','notes/export.md',[]],
  ['json-export','Implement the JSON exporter','Write the CLI exporter.','A sample export validates against the schema.','src/export.ts',['event-schema']],
  ['guide-example','Prepare a guide example','Create a sample event.','The sample validates against the shared schema.','examples/event.json',['event-schema']],
  ['export-guide','Document the export','Document how to export and validate events.','The guide reproduces the example output.','docs/export.md',['guide-example']],
].map(([key,title,description,acceptance,path,blockedBy])=>({key,title,description,acceptance,owns:[path],blockedBy,requirements:['R1'],assignment:{capability:'standard',reasoning:'off'}}));
const record = store.change(discovery.id,row=>{
  const spec = {status:SpecStatus.Interrogating,version:1,acceptedRevision:row.revision,draft};
  row.specification = {...spec,coverageRevision:coverageToken(spec)};
  row.leadPlan.draft = applyDeliveryPolicy(draftSchema.parse({summary:'Ship the CLI and guide independently. Keep exploratory notes local.',tasks}),policy);
  row.planSpecificationRevision = specificationToken(spec);
});
handoffDraft(record, true);
const usage = {input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
const turn = (role,content) => session.appendMessage(role === 'user' ? {role,content,timestamp:Date.now()} :
  {role,content:[{type:'text',text:content}],api:'openai-completions',provider:'fixture',model:'tiny',usage,stopReason:'stop',timestamp:Date.now()});
turn('user','Please prepare an event exporter and a guide. Both need to agree on the event format.');
turn('assistant','The CLI and guide can share one schema. Should they ship together, or do you want separate pull requests?');
turn('user',objective+' Keep the exploratory notes local. I want to review each PR before merge.');
session.appendMessage({role:'assistant',content:[{type:'toolCall',id:'plan-export',name:'draft_implementation_plan',arguments:record.leadPlan.draft}],
  api:'openai-completions',provider:'fixture',model:'tiny',usage,stopReason:'toolUse',timestamp:Date.now()});
session.appendMessage({role:'toolResult',toolCallId:'plan-export',toolName:'draft_implementation_plan',content:[{type:'text',text:'Draft saved.'}],isError:false,timestamp:Date.now()});
turn('assistant','The exporter and the guide each have their own PR. The guide includes a validated sample. The exploratory notes stay in this checkout.');
turn('user','I want to review the specification, graph and both PRs together before creating tasks.');
turn('assistant','The specification and the five beads are ready for handoff review.');
session.appendCustomEntry('studio:discovery',{id:record.id,project:record.project});
// Restore the lead model with the saved conversation; the profile comes from global configuration.
session.appendModelChange('openai-codex','local-review');
console.log(JSON.stringify({id:record.id,session:session.getSessionFile()}));store.close();
"""
    seeded = subprocess.run(["bun", "--no-env-file", "-e", source, str(project)], env=env, cwd=root,
                            text=True, capture_output=True, check=True, timeout=30)
    record = json.loads(seeded.stdout)
    terminal = terminal_type(project, env, output, record["session"], columns=132, rows=36, model="openai-codex/local-review")
    before = list(bead_reads)
    try:
        def frame():
            # Inspect only the attached review. The transcript behind it also contains a graph.
            for y, line in enumerate(terminal.screen.display):
                x = line.find("╭─ Approve Event export and guide")
                if x >= 0:
                    edge = line.find("╮", x)
                    for end in range(y + 1, terminal.screen.lines):
                        if edge > x and terminal.screen.display[end][x] == "╰":
                            return [row[x + 2:edge - 1] for row in terminal.screen.display[y + 1:end]]
            return []

        def open_review():
            terminal.send("/plan-approve\r")
            terminal.wait(lambda: any("▸ Overview" in line for line in frame()), "Approval did not open its overview")

        def cancel():
            terminal.send("\x1b")
            terminal.wait(lambda: not frame(), "Escape did not dismiss the approval")

        # The transcript is restored after extension and shortcut binding. The rail alone can paint before then.
        terminal.contains("The specification and the five beads are ready for handoff review.")
        terminal.wait_for_rail()
        terminal.contains("local-review")
        open_review()
        first_page = frame()
        assert any("Implementation" in line and "Delivery" in line for line in first_page), first_page
        wide = " ".join(" ".join(first_page).split())
        for item in ("◇ Draft · v1", "● 13 satisfied", "After Define the event schema", "R1 Export events using a documented JSON schema",
                     "No prerequisites"):
            assert item in wide, (item, wide)
        column = next(line.index("Delivery") for line in first_page if "Delivery" in line)
        delivery = [line[column:].strip() for line in first_page if line[column - 2] == "│"]
        assert " ".join(text for text in delivery if text) == (
            "Delivery  2 PRs Implement the JSON exporter Also includes Define the event schema Document the export "
            "Also includes Define the event schema, Prepare a guide example Stays local Record exploratory notes "
            "Merge · Manual approval"
        ), delivery
        terminal.assert_foreground("● 13 satisfied", "status.success")
        first_x = next(line.index("╭─ Approve") for line in terminal.screen.display if "╭─ Approve" in line)
        terminal.assert_foreground("R1", "accent", start=first_x + 1)
        terminal.capture("socrates-handoff")
        cancel()
        terminal.wait_for_rail()

        terminal.resize(60, 24)
        open_review()
        assert "Implementation" in " ".join(frame()) and "Enter more" in " ".join(frame()), frame()
        assert not any("Implementation" in line and "Delivery" in line for line in frame()), frame()
        terminal.capture("socrates-handoff")
        pages = []
        for _ in range(60):
            current = frame()
            pages.append(" ".join(" ".join(current).split()))
            if "▸ Specification" in pages[-1] and "Scope" in pages[-1] and "Requirements" in pages[-1]:
                terminal.capture("socrates-reviewed-specification")
            if "standard" in pages[-1] and "off reasoning" in pages[-1] and "Owns" in pages[-1]:
                terminal.capture("socrates-worker-assignment")
            if "Enter approve spec and queue work" in pages[-1]:
                break  # Leave the final authorization to an operator.
            terminal.send("\r")
            terminal.wait(lambda: bool(frame()) and frame() != current, "Enter did not advance the displayed review")
        else:
            raise AssertionError("Final approval was unreachable: " + str(pages))
        evidence = " ".join(pages)
        for item in ("Delivery 2 PRs", "Also includes Define the event schema, Prepare a guide example", "Merge · Manual approval",
                     "▸ Specification", "R1", "▸ Bead details", "schema/events.json", "notes/export.md", "src/export.ts",
                     "examples/event.json", "docs/export.md", "• R1 Export events using a documented JSON schema",
                     "standard off reasoning", "openai-codex/local-review"):
            assert item in evidence, (item, pages)
        assert "▸ Bead details" in pages[-1], pages[-1]
        assert "The guide reproduces the example output." not in evidence, evidence
        assert "Controller check" not in evidence, evidence
        assert "Worker standard" not in evidence, evidence
        cancel()
        terminal.contains("Specification")
        assert before == bead_reads, bead_reads
        with sqlite3.connect(Path(env["STUDIO_STATE_DIR"]) / "discoveries.sqlite") as db:
            saved = json.loads(db.execute("SELECT record FROM discoveries WHERE id=?", (record["id"],)).fetchone()[0])
        assert "handoff" not in saved and "approved" not in saved, saved
        assert saved["specification"]["status"] == "interrogating", saved
    finally:
        terminal.close()


def check_csv_workflow(terminal, home):
    def decision_rows():
        display = terminal.screen.display
        for y, row in enumerate(display):
            if "╭─ Decision" not in row:
                continue
            left = row.index("╭─ Decision")
            right = row.index("╮", left)
            return [line[left + 1:right] for line in display[y + 1:] if line[left] == "│"]
        return []

    def decision_content():
        return " ".join(" ".join(decision_rows()).replace("▎", "").split())

    def preview_rows():
        rows = decision_rows()
        rule = next((i for i, row in enumerate(rows) if row.strip().startswith("────")), -1)
        return rows[rule + 1:]

    def saved(kind):
        with sqlite3.connect(home / "state/discoveries.sqlite") as db:
            row = db.execute(
                "SELECT record FROM discoveries WHERE json_extract(record, '$.title') = ?",
                (f"CSV {kind}",),
            ).fetchone()
        assert row is not None, kind
        return json.loads(row[0])

    terminal.send("/socrates CSV guided\r")
    terminal.wait_for_rail()
    terminal.send(csv_brief + "\r")
    terminal.contains(csv_diagram)
    terminal.contains("Gets row diagnostics")
    rail = " ".join(terminal.rail_text().split())
    assert f"○ Scope ◆ · ◐ Risk: {csv_action}" in rail, rail
    assert "◐ Verification · ◐ Harmony: Check identical row errors." in rail, rail
    terminal.assert_styled_text("Risk:", bold=True)
    assert any("Risk: " + csv_action.split()[0] in row for row in terminal.screen.display)
    assert rail.count(csv_action) == 1, rail
    terminal.capture("workflow-properties")
    csv_diagram_seen.set()
    terminal.contains(csv_question)
    terminal.contains(csv_context)
    terminal.wait(lambda: any(csv_question + " " + csv_context in row for row in decision_rows()),
                  "The question and its context should share a wrapped line")
    terminal.wait(lambda: any(
        "Shared validator" in row and csv_alternative in row and "Type an answer" in row
        for row in decision_rows()), "Fitting options did not share a single row")
    terminal.wait(lambda: any("Use one validation rule set." in row for row in preview_rows()),
                  "The selected option preview did not appear below the option bar")
    terminal.wait(lambda: any("↑↑↑ Same row errors." in row for row in preview_rows()),
                  "The selected trade-offs did not appear below the option bar")
    assert all("│" not in row for row in preview_rows()), decision_rows()
    top = next(y for y, row in enumerate(terminal.screen.display) if row.startswith("╭─ Decision"))
    bottom = next(y for y in range(top + 1, terminal.screen.lines) if terminal.screen.display[y].startswith("╰"))
    assert terminal.screen.display[top].endswith("╮") and bottom - top >= 7, terminal.text()
    assert "Waiting for your answer" not in terminal.text(), terminal.text()
    terminal.contains("↑↑↑ Same row errors.")
    terminal.contains("↑↑ One fixture set.")
    terminal.contains("↓ Shared release timing.")
    terminal.contains("↓↓ Coupled fixes.")
    terminal.contains("◇ Rules align.")
    for glyph, tone in (("↑", "status.success"), ("↓", "status.error"), ("◇", "status.warning")):
        terminal.assert_styled_text(glyph, fg=tone, lines=range(top + 1, bottom))
    assert saved("guided")["specification"]["exchange"]["prompt"]["question"] == csv_question
    options = saved("guided")["specification"]["exchange"]["prompt"]["options"]
    assert options[0]["tradeoffs"]["condition"] == "Rules align."
    assert saved("guided")["specification"]["exchange"]["prompt"]["recommendation"] == {
        "option": csv_alternative, "rationale": csv_rationale_markdown,
    }
    terminal.contains("★ Separate validators")
    terminal.contains("→ Shared validator")
    assert csv_rationale not in decision_content(), terminal.text()
    terminal.capture("workflow-question")
    terminal.send(";")
    terminal.wait(lambda: any(
        "a Shared validator" in row and "s ★ Separate validators" in row and "d Type an answer" in row
        for row in decision_rows()), "Hints changed the geometry of the option row")
    terminal.capture("workflow-question-hints")
    terminal.send("\x1b")
    terminal.contains("→ Shared validator")
    terminal.send("\x1b[C")
    terminal.wait(lambda: "↓↓↓ Rules may drift." in decision_content(),
                  "Changing focus did not update the trade-off section")
    terminal.wait(lambda: "as each path evolves." in decision_content(),
                  "The wide decision should show the full benefit without hiding the cost")
    terminal.wait(lambda: "Model recommendation " + csv_rationale in decision_content(),
                  "The recommended option did not show its rationale with its trade-offs")
    terminal.contains("→ ★ Separate validators")
    terminal.contains("▎ ★ Model recommendation")
    terminal.assert_styled_text("▎", fg="accent")
    terminal.assert_styled_text("Model recommendation", fg="accent", bold=True)
    terminal.assert_styled_text("read-only", bold=True)
    terminal.assert_styled_text("Give each path its own policy.", bold=True)
    terminal.assert_styled_text("Preview", bold=True)
    terminal.assert_styled_text("Apply", bold=True)
    terminal.capture("workflow-question-alternative")
    terminal.send("l")
    terminal.wait(
        lambda: "Preview and Apply can change their rules independently as each path evolves."
        in " ".join(" ".join(decision_rows()).split()),
        "The full trade-off was not visible in details",
    )
    terminal.wait(lambda: any("▎ ★ Model recommendation" in row for row in decision_rows()),
                  "The details view should render the same recommendation callout")
    terminal.send("h")
    terminal.wait(lambda: "↓↓↓ Rules may drift." in decision_content(), "Details did not return to the chosen option")
    assert "answer" not in saved("guided")["specification"]["exchange"]
    terminal.send("\x1b[D")
    terminal.contains("↓↓ Coupled fixes.")
    terminal.send("\x1b")
    terminal.contains("The CSV question is still open.")
    terminal.wait_for_rail()
    assert "answer" not in saved("guided")["specification"]["exchange"]
    terminal.resize(60, 24)
    terminal.send("/socrates\r")
    terminal.contains(csv_context)
    terminal.contains("→ Shared validator")
    terminal.contains("Trade-offs")
    terminal.contains("↑↑↑ Same row errors.")
    terminal.contains("↓↓ Coupled fixes.")
    terminal.contains("◇ Rules align.")
    terminal.wait(lambda: any(row.startswith("╰─") and "Esc " in row and "…" not in row
                              for row in terminal.screen.display),
                  "The narrow decision footer hid a keyboard control")
    terminal.capture("workflow-question")
    terminal.resize(54, 18)
    terminal.contains("→ Shared validator")
    terminal.wait(lambda: csv_alternative in decision_content().replace("╰ ", "").replace("╎ ", ""),
                  "The narrow layout dropped part of an option label")
    terminal.send("j")
    terminal.wait(lambda: "Ctrl+U/Ctrl+D" in terminal.text() and "Give each path" in terminal.text(),
                  "The long answer should advertise scrolling")
    terminal.send("\x1b[6~")
    terminal.pump(0.15)
    assert "→ ★ Separate" in terminal.text(), terminal.text()
    for _ in range(3):
        terminal.send("\x04")
    terminal.contains("↓↓↓ Rules may drift.")
    terminal.wait(lambda: csv_rationale in decision_content(),
                  "The model rationale was not reachable in the narrow decision")
    assert f"Selected · {csv_alternative}" in decision_content(), decision_rows()
    assert sum("▎" in row for row in decision_rows()) >= 3, terminal.text()
    terminal.contains("Enter show choice")
    terminal.capture("workflow-question-scrolled-tradeoffs")
    terminal.send("\x15")
    terminal.contains("Give each path")
    terminal.send("\x04")
    terminal.contains("Enter show choice")
    terminal.send("\r")
    terminal.contains("→ ★ Separate")
    assert "Selected · " not in decision_content(), decision_rows()
    assert "answer" not in saved("guided")["specification"]["exchange"]
    terminal.send("k")
    terminal.resize(60, 24)
    terminal.contains("→ Shared validator")
    terminal.send("\r")
    terminal.contains("Decision D1 · Use one shared validator")
    terminal.contains("R1 acceptance · " + csv_acceptance)
    terminal.capture("workflow-answer-recap")
    csv_recap_seen.set()
    terminal.contains("Freeze specification for CSV guided")
    assert saved("guided")["specification"]["status"] == "interrogating"
    terminal.send("\x1b")
    terminal.wait(lambda: "Freeze specification for CSV guided" not in terminal.text(), "Dismissed freeze reopened")
    guided = saved("guided")
    assert "exchange" not in guided["specification"]
    assert guided["specification"]["draft"]["requirements"][0]["acceptance"] == csv_acceptance
    terminal.resize(wide_columns, wide_rows)
    terminal.send("/socrates CSV complete\r")
    terminal.wait_for_rail()
    start = len(received_requests)
    terminal.send(csv_complete + "\r")
    terminal.contains("Freeze specification for CSV complete")
    complete = saved("complete")
    assert "exchange" not in complete["specification"]
    for request in received_requests[start:]:
        messages = request["messages"]
        brief = next((index for index, message in enumerate(messages) if message_text(message) == csv_complete), None)
        if brief is not None:
            assert not any(call.get("id") == "csv-question"
                           for message in messages[brief + 1:] for call in message.get("tool_calls", []))
    assert complete["specification"]["draft"]["requirements"] == guided["specification"]["draft"]["requirements"]
    assert complete["leadPlan"]["draft"] == guided["leadPlan"]["draft"]
    terminal.contains("Tab property evidence")
    terminal.contains("Acceptance")
    assert any("Requirements" in line and "Decisions" in line for line in terminal.screen.display), terminal.text()
    terminal.assert_mark("Acceptance", "◎", "accent")
    terminal.assert_mark("D1", "●", "status.success")
    assert not any("· resolved" in line.lower() for line in terminal.screen.display)
    terminal.capture("workflow-freeze-summary")
    terminal.send("\t")
    terminal.contains("Property assessments")
    terminal.contains("Tab summary")
    def evidence_text():
        return " ".join(" ".join(line.strip().strip("│") for line in terminal.screen.display).split())
    rationale = "The brief and R1 define read-only preview and guarded apply."
    terminal.wait(lambda: rationale in evidence_text(), "The Markdown evidence omitted its rationale")
    terminal.assert_mark("Problem First", "●", "status.success")
    assert "· Satisfied" not in evidence_text()
    assert evidence_text().count(rationale) == 1
    assert "**read-only preview**" not in terminal.text() and "`R1`" not in terminal.text()
    terminal.send("\r")
    assert saved("complete")["specification"]["status"] == "interrogating"
    terminal.capture("workflow-freeze-evidence")
    terminal.send("\x1b")
    assert saved("complete")["specification"]["status"] == "interrogating"
    assert "studio:" not in terminal.text()
    terminal.send("\x0f")
    terminal.contains("studio:")
    terminal.send("\x0f")
    terminal.wait(lambda: "studio:" not in terminal.text(), "Document output did not collapse")
    terminal.resize(60, 24)
    terminal.send("/spec-freeze\r")
    terminal.contains("Tab property evidence")
    terminal.capture("workflow-freeze-summary")
    for _ in range(8):
        if "Enter freeze spec" in terminal.text():
            break
        terminal.send("\r")
    terminal.contains("Enter freeze spec")
    assert saved("complete")["specification"]["status"] == "interrogating"
    terminal.send("\r")
    terminal.contains(csv_finished)
    complete = saved("complete")
    assert complete["specification"]["status"] == "frozen"
    assert "approved" not in complete and "handoff" not in complete
    terminal.send("/socrates-status spec\r")
    terminal.contains("Socrates v1")
    terminal.contains("Requirements")
    terminal.capture("workflow-specification")
    terminal.send("\x1b")


def run(output, launcher):
    terminal_type = partial(Terminal, launcher=launcher)
    package = launcher.resolve().parents[1]
    print("Preparing the local Socrates and Beads fixtures", flush=True)
    # A Darwin sockaddr_un path must fit in 104 bytes, including Studio's activation socket suffix.
    temp_parent = "/private/tmp" if sys.platform == "darwin" else None
    with tempfile.TemporaryDirectory(prefix="st-ui-", dir=temp_parent) as directory, FixtureServer(("127.0.0.1", 0), Provider) as provider, ExitStack() as cleanup:
        home = Path(directory).resolve()
        agent = home / ".pi/agent"
        agent.mkdir(parents=True)
        project = home / "project"
        project.mkdir()
        subprocess.run(["git", "init", "--initial-branch=main", str(project)], check=True, capture_output=True, timeout=30)
        (home / "config.toml").write_text('[keybindings.lead]\ntoggleStatus = "ctrl+."\n')
        toggle_status = "\x1b[46;5u"
        (agent / "models.json").write_text(json.dumps({"providers":{"fixture":{"baseUrl":f"http://127.0.0.1:{provider.server_port}/v1","api":"openai-completions","apiKey":"fixture","models":[{"id":"tiny"}]}}}))
        env = {**os.environ, "HOME":str(home), "PI_CODING_AGENT_DIR":str(agent), "STUDIO_CONFIG":str(home / "config.toml"), "STUDIO_STATE_DIR":str(home / "state"), "TERM":"xterm-256color", "COLORTERM":"truecolor", "PI_TELEMETRY":"0", "PI_SKIP_VERSION_CHECK":"1"}
        subprocess.run([sys.executable, str(package / "scripts/configure.py"), str(package), str(agent)], env=env, check=True, stdout=subprocess.DEVNULL, timeout=30)
        settings_path = agent / "settings.json"
        settings = json.loads(settings_path.read_text())
        settings["retry"] = {"enabled": False, "maxRetries": 0}
        settings_path.write_text(json.dumps(settings))
        records = seed(project, env, f'http://127.0.0.1:{provider.server_port}')
        provider.in_progress_draft = records['inProgress']
        provider.ready_draft = records['readyDraft']
        provider.graph_draft = records['graphDraft']
        linked_beads.update(records['beads'])
        Thread(target=provider.serve_forever, daemon=True).start()
        cleanup.callback(provider.shutdown)
        terminal = terminal_type(project, env, output, records['session'])

        def resume_discovery(title, offset):
            terminal.send("/discoveries\r")
            terminal.contains("Select a saved discovery")
            for _ in range(offset):
                terminal.send("\x1b[B")
            terminal.wait(
                lambda: any(line.lstrip().startswith("→ #") and title in line for line in terminal.screen.display),
                f"Picker did not highlight {title!r}",
            )
            terminal.send("\r")
            terminal.wait(lambda: "Select a saved discovery" not in terminal.text(), "Picker did not close")
            terminal.send("/socrates\r")

        try:
            terminal.wait(
                lambda: any("\U000f0104 ~/project" in line and "tiny" in line for line in terminal.screen.display),
                "Studio's native session did not finish initialization",
            )
            terminal.wait_for_session()
            terminal.check_property_focus()
            terminal.send("/socrates-status min\r")
            terminal.wait(lambda: terminal.rail_start() is None, "The status command did not collapse the sidebar")
            terminal.send("/socrates\r")
            terminal.wait_for_rail()
            terminal.check_property_focus()
            terminal.check_lead_wrap(resume_sentence)
            assert not bead_reads, bead_reads
            terminal.assert_mark("Verification", "◐", "status.warning")
            draft = "Explain which properties remain open and what evidence would settle them after late specification changes."
            terminal.send(draft)
            terminal.check_lead_wrap(draft)
            terminal.send("\x1b[D")
            terminal.send("\x1b[D")
            terminal.send(toggle_status)
            terminal.wait(lambda: terminal.rail_start() is None and any(draft in line for line in terminal.screen.display),
                          "Collapsing the sidebar did not restore the full editor width")
            terminal.send(toggle_status)
            terminal.wait_for_rail()
            terminal.check_lead_wrap(draft)
            terminal.send(" request")  # Insert before 's.' to prove the mid-draft cursor survived.
            terminal.send("\r")
            terminal.wait(lambda: any(draft[:-2] + " requests." in str(m.get("content"))
                                      for request in received_requests for m in request["messages"] if m["role"] == "user"),
                          "The submitted prompt lost its contents or cursor position")
            terminal.wait(guidance_received.is_set, "Studio did not deliver the operator's guidance")
            terminal.wait(lambda: "Reviewing new input" in terminal.rail_text(),
                          "The sidebar did not show that the operator's input is under review")
            terminal.check_property_focus()
            assert "↺" not in terminal.rail_text(), terminal.rail_text()
            terminal.capture("socrates-input-review", rail_image="socrates-input-review.png")
            release_reassessment.set()
            terminal.check_lead_wrap(review_sentence)
            terminal.check_property_focus()
            terminal.capture("socrates-sidebar-properties", rail_image="socrates-property-sidebar.png")
            terminal.resize(104, 26)
            terminal.check_property_focus()
            terminal.capture("socrates-sidebar-properties")
            terminal.resize(wide_columns, wide_rows)
            terminal.wait_for_rail()
            terminal.send("What evidence still needs a decision?")
            terminal.resize(60, 24)
            terminal.wait(lambda: terminal.rail_start() is None and "Specification" in terminal.text() and
                          "Implementation" in terminal.text(), "The narrow console did not restore the status dock")
            terminal.contains("What evidence still needs a decision?")
            def compact_dock():
                return any("Specification" in line and "2 open" in line for line in terminal.screen.display)

            terminal.wait(compact_dock, "The compact dock did not show the specification counts")
            # Send a real SGR mouse press and release on the former disclosure.
            row = next(y for y, line in enumerate(terminal.screen.display, 1)
                       if "Specification" in line and "2 open" in line)
            terminal.send(f"\x1b[<0;3;{row}M\x1b[<0;3;{row}m")
            terminal.send("!")
            terminal.contains("What evidence still needs a decision?!")
            assert compact_dock(), terminal.text()
            terminal.send("\x7f")
            terminal.assert_foreground("2 open", "status.error")
            terminal.assert_foreground("2 partial", "status.warning")
            terminal.capture("status-narrow-dock")
            terminal.send(toggle_status)
            terminal.contains("share a draft")
            terminal.contains("What evidence still needs a decision?")
            dock = terminal.text().rpartition("Specification")[2].partition("Implementation")[0]
            assert "share a draft" in " ".join(dock.split()), dock
            terminal.assert_mark("Scope", "○", "status.error")
            terminal.capture("status-narrow-properties")
            terminal.send(toggle_status)
            terminal.wait(compact_dock, "The configured status shortcut did not collapse the dock")
            terminal.send("\x15")
            terminal.send("/socrates\r")
            terminal.contains("share a draft")
            terminal.wait(lambda: terminal.rail_start() is None, "A narrow terminal reserved a side column")
            terminal.send("What would cover the handoff?")
            terminal.resize(wide_columns, wide_rows)
            terminal.wait_for_rail()
            terminal.contains("What would cover the handoff?")
            terminal.send("\x15")
            terminal.send("/socrates-status inspect\r")
            terminal.contains("Needs attention")
            terminal.attached_inspector("Status inspection")
            terminal.contains("▸ Satisfied 9")
            terminal.contains("Wave 2")
            terminal.wait(lambda: any("Specification" in line and "Implementation" in line for line in terminal.screen.display), "Wide inspector did not show parallel columns")
            assert "Problem First" not in terminal.text(), terminal.text()
            terminal.assert_foreground("2 open", "status.error")
            terminal.assert_foreground("2 partial", "status.warning")
            terminal.assert_foreground("9 satisfied", "status.success")
            terminal.select_row("Satisfied 9")
            terminal.send("\r")
            terminal.contains("Problem First")
            terminal.assert_mark("Problem First", "●", "status.success")
            terminal.send("\r")
            terminal.contains("▸ Satisfied 9")
            terminal.select_row("Verification")
            terminal.assert_mark("Verification", "◐", "status.warning")
            terminal.assert_mark("Harmony", "○", "status.error")
            terminal.send("\r")
            terminal.inspector_contains("Question and resume are covered.")
            terminal.assert_foreground("◐ Partial", "status.warning")
            terminal.close_detail()
            terminal.send("\t")
            terminal.select_row("Keep the lead available")
            terminal.assert_background("Keep the lead available", "selection.bg")
            terminal.capture("status-board-wide")
            terminal.resize(60, 24)
            terminal.contains("Implementation")
            terminal.contains("Specification")
            terminal.send("\r")
            terminal.inspector_contains("Toggling the sidebar preserves the complete unsent prompt.")
            terminal.contains("Requirements · R1")
            terminal.contains("Depends on · assess")
            terminal.capture("status-board-task-detail")
            terminal.close_detail()
            terminal.send("\t")
            terminal.wait_for_selection("Verification")
            terminal.send("\r")
            terminal.inspector_contains("Question and resume are covered.")
            terminal.capture("status-board-property-detail")
            terminal.close_detail()
            terminal.resize(wide_columns, wide_rows)
            terminal.send("?")
            terminal.contains("Enter")
            terminal.send("?")
            terminal.send("\x1b")

            terminal.wait_for_rail()
            terminal.send(resolve_prompt + "\r")
            terminal.contains("Freeze specification for Status inspection")
            terminal.send("\x1b")
            terminal.check_lead_wrap(review_ready)
            terminal.check_dependency_graph()
            assert "Proposed beads" not in terminal.rail_text(), terminal.rail_text()
            assert "Verification" not in terminal.rail_text(), terminal.rail_text()
            assert not bead_reads, bead_reads
            terminal.capture("socrates-sidebar-graph")

            resume_discovery("Question in progress", 3)
            terminal.contains("Which verification boundary should we use?")
            terminal.send("\x1b")
            terminal.contains("Waiting for your answer")
            terminal.capture("status-dock-question")
            with sqlite3.connect(home / "state/discoveries.sqlite") as db:
                pending = json.loads(db.execute("SELECT record FROM discoveries WHERE id=?", (records["question"],)).fetchone()[0])
            assert "answer" not in pending["specification"]["exchange"], pending
            terminal.send("/socrates\r")
            terminal.contains("Focused native check")
            terminal.send("\r")
            terminal.wait(request_started.is_set, "Native lead did not resume the recorded answer")
            terminal.contains("Updating the draft")
            terminal.capture("status-dock-working")
            release_response.set()
            terminal.contains("Awaiting incorporation")
            terminal.send("/socrates-status inspect\r")
            terminal.inspector_contains("9 satisfied")
            terminal.assert_foreground("2 open", "status.error")
            terminal.assert_foreground("2 partial", "status.warning")
            assert "recheck" not in " ".join(terminal.inspector_lines()).lower(), terminal.text()
            terminal.select_row("Verification")
            terminal.send("\r")
            terminal.inspector_contains("Question and resume are covered.")
            terminal.assert_foreground("◐ Partial", "status.warning")
            terminal.capture("status-board-answer-evidence")
            terminal.close_detail()
            terminal.send("\x1b")
            terminal.wait_for_rail()

            with sqlite3.connect(home / "state/discoveries.sqlite") as db:
                saved = json.loads(db.execute("SELECT record FROM discoveries WHERE id=?", (records["question"],)).fetchone()[0])
            assert saved["specification"]["exchange"]["answer"]["text"] == "Focused native check", saved
            assert saved["specification"]["draft"]["coverage"] == pending["specification"]["draft"]["coverage"], saved
            assert saved["specification"]["status"] == "interrogating", saved
            assert "graph" not in saved and "approved" not in saved, saved

            before_resume = len(received_requests)
            resume_discovery("Legacy discovery", 2)
            terminal.wait(lambda: any("Resume Socrates discovery" in str(request["messages"][-1]["content"])
                                      for request in received_requests[before_resume:]),
                          "Legacy open properties did not resume discovery")
            terminal.contains("Problem First")
            terminal.send("/socrates-status inspect\r")
            terminal.contains("13 open")
            terminal.select_row("Problem First")
            terminal.assert_mark("Problem First", "○", "status.error")
            terminal.capture("status-board-legacy-open")
            terminal.send("\x1b")
            resume_discovery("Specification and linked work", 0)
            terminal.wait_for_rail()
            terminal.wait(lambda: any("×" in line and "Verify the handoff" in line
                                      for line in terminal.rail_text().splitlines()),
                          "The linked Beads statuses did not load")
            terminal.send('Explain the progress of the linked work.\r')
            terminal.wait_for_rail()
            terminal.check_lead_wrap(linked_sentence)
            terminal.assert_rail_mark('Verify the handoff', '×', 'status.error')
            terminal.assert_rail_mark('Keep the lead available', '◐', 'accent')
            terminal.assert_rail_mark('Record property evidence', '●', 'status.success')
            terminal.send('What would unblock verification?')
            terminal.capture('status-sidebar-linked')
            terminal.send(toggle_status)
            terminal.wait(lambda: terminal.rail_start() is None and any(linked_sentence in line for line in terminal.screen.display),
                          'Hiding the sidebar did not restore the transcript to its full width')
            terminal.contains('What would unblock verification?')
            terminal.capture('status-sidebar-hidden')
            terminal.send('\x15')
            terminal.send('/socrates-status inspect\r')
            terminal.contains('Wave 3')
            terminal.assert_mark('Record property evidence', '●', 'status.success')
            terminal.assert_mark('Keep the lead available', '◐', 'accent')
            terminal.assert_mark('Verify the handoff', '×', 'status.error')
            for title, state in (("Record property evidence", "Closed"), ("Keep the lead available", "In progress"),
                                 ("Verify the handoff", "Blocked")):
                assert any(title in line and line.rstrip().endswith(state) for line in terminal.inspector_lines()), terminal.text()
            terminal.capture('status-board-linked')
            terminal.send('\x1b')
            terminal.wait(lambda: not any(line.strip() == "? keys" for line in terminal.inspector_lines()),
                          "The evidence board did not close before opening the plan")
            terminal.send('/plan\r')
            terminal.contains('Enter details')
            def selected_task(title):
                terminal.wait(lambda: any(line.lstrip().startswith('› ') and
                                          (line.rstrip().endswith('  ' + title) or '  ' + title + ' · ' in line)
                                          for line in terminal.inspector_lines()),
                              f"The plan graph did not select {title!r}")
            selected_task('Record property evidence')
            for title in ('Keep the lead available', 'Verify the handoff'):
                terminal.send('j')
                selected_task(title)
            terminal.assert_mark('Verify the handoff', '×', 'status.error')
            linked_beads['bd-verify']['status'] = 'open'
            terminal.wait(lambda: any("1 open" in line for line in terminal.inspector_lines()),
                          "The open count in the plan inspector did not refresh", timeout=15)
            terminal.send('\r')
            terminal.inspector_contains('The selected bead matches the reviewed work.')
            assert set(bead_reads) == {'/v0/beads/context', *(f'/v0/beads/issues/{key}' for key in linked_beads)}, bead_reads
            assert not provider_errors, provider_errors
        finally:
            release_response.set()
            terminal.close()
        check_worker_sidebar(terminal_type, project, env, output,
                             {'url': f'http://127.0.0.1:{provider.server_port}', 'projectId': beads_project, 'reviewOnly': True},
                             linked_beads, records['readyDraft'])
        terminal = terminal_type(project, env, output, records['planOnlySession'], mode='regular')
        try:
            terminal.wait_for_rail()
            terminal.contains("Local plan")
            terminal.check_dependency_graph()
            # The retained tool call draws its graph in the transcript as well.
            lead_width = terminal.rail_start()
            def transcript():
                return "\n".join(line[:lead_width] for line in terminal.screen.display)
            terminal.wait(lambda: all(text in transcript() for text in
                                      ("4 tasks", "Keep assessment history", "Review changes in the dock")),
                          "The lead did not show the replayed dependency graph")
            assert 'Wave 1' not in transcript() and 'Wave 2' not in transcript(), transcript()
            terminal.send("\x0f")  # Expand a completed call after replaying its transcript.
            terminal.contains("Both versions can be reviewed in the dock.")
            terminal.send("\x0f")
            regular_draft = "Confirm that reviewing a standalone task and its requirements preserves my unsent message in regular mode."
            terminal.send(regular_draft)
            terminal.check_lead_wrap(regular_draft)
            terminal.send(toggle_status)
            terminal.wait(lambda: terminal.rail_start() is None and any(regular_draft in line for line in terminal.screen.display),
                          "Regular mode did not restore the full editor width")
            terminal.send(toggle_status)
            terminal.wait_for_rail()
            terminal.send("\x15")
            terminal.send("/plan\r")
            terminal.contains("Enter details")
            terminal.contains("Record property evidence")
            plan_view = "\n".join(terminal.attached_inspector("Standalone work breakdown", "Enter details"))
            assert 'No Socrates specification' not in plan_view and 'Wave 1' not in plan_view, plan_view
            terminal.resize(60, 24)
            terminal.contains("Review changes in the dock")
            terminal.capture("status-board-plan-only")
            terminal.send("\r")
            terminal.inspector_contains("Old assessments remain inspectable after a revision.")
            terminal.send("\x1b")
            terminal.contains("Enter details")
            terminal.send("\x1b")
            terminal.resize(wide_columns, wide_rows)
            terminal.wait_for_rail()
            terminal.send("/socrates-status min\r")
            terminal.wait(lambda: terminal.rail_start() is None, "The old plan's sidebar did not close")
            terminal.send("/socrates Fresh discovery\r")
            terminal.wait_for_rail()
            terminal.contains("Not planned")
            terminal.contains("Problem First")
            terminal.assert_mark("Problem First", "○", "status.error")
            assert "Review changes in the dock" not in terminal.rail_text(), terminal.rail_text()
            terminal.send(ownership_prompt + "\r")
            terminal.contains("Assessment ownership")
            terminal.contains("Discovery store")
            terminal.wait_for_rail()
            terminal.capture("socrates-draft-diagram")
            release_diagram.set()
            terminal.contains(ownership_question)
            terminal.contains(ownership_answer)
            with sqlite3.connect(home / "state/discoveries.sqlite") as db:
                query = "SELECT record FROM discoveries WHERE json_extract(record, '$.title') = 'Fresh discovery'"
                pending = json.loads(db.execute(query).fetchone()[0])["specification"]
                assert pending["exchange"]["prompt"]["question"] == ownership_question and "answer" not in pending["exchange"]
                assert pending["draft"]["blockingQuestions"] == [ownership_question]
                terminal.send("\r")
                terminal.contains("The ownership decision is recorded.")
                saved = json.loads(db.execute(query).fetchone()[0])["specification"]
            assert "exchange" not in saved and saved["draft"]["blockingQuestions"] == [], saved
            assert saved["draft"]["decisions"][0]["evidence"] == ownership_answer, saved
            assert saved["draft"]["requirements"][0]["acceptance"] == ownership_criterion, saved
            original = {item["propertyId"]: item for item in pending["draft"]["coverage"]["assessments"]}
            revised = {item["propertyId"]: item for item in saved["draft"]["coverage"]["assessments"]}
            assert revised.keys() == original.keys(), revised
            assert {key for key in revised if revised[key] != original[key]} == {"scope", "verification"}, revised
            assert revised["scope"]["status"] == "satisfied" and revised["scope"]["reason"] == ownership_answer, revised
            assert revised["verification"]["status"] == "partial" and "R1" in revised["verification"]["reason"], revised
            terminal.contains("Checked the saved discovery for remaining gaps.")
        finally:
            terminal.close()
        terminal = terminal_type(project, env, output, records['csvSession'])
        try:
            terminal.contains(csv_start)
            check_csv_workflow(terminal, home)
        finally:
            terminal.close()
        check_publication_review(terminal_type, project, env, output, f"http://127.0.0.1:{provider.server_port}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, help="Keep dark terminal screenshots and matching text")
    parser.add_argument("--studio", type=Path, default=root / "scripts/studio",
                        help="Run the source launcher or an installed Studio executable with its packaged configuration")
    # A stuck native call cannot reach wait()'s assertion. Give CI its Python stacks.
    faulthandler.dump_traceback_later(120, exit=bool(os.environ.get("CI")))
    try:
        options = parser.parse_args()
        run(options.output, options.studio.absolute())
    finally:
        faulthandler.cancel_dump_traceback_later()
    print("Native property-first planning, design diagrams and decisions, reviewed graph expansion, palette surfaces, and fullscreen, regular and narrow terminal interactions passed.")
