#!/usr/bin/env python3
"""Compare ordinary Studio lead sessions on a fixed, independently scored audit."""
import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import statistics
import subprocess
import sys
import tempfile
import time


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def tree_hash(root):
    digest = hashlib.sha256()
    for path in sorted(root.rglob("*")):
        if path.is_file():
            digest.update(path.relative_to(root).as_posix().encode() + b"\0")
            digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def inspect_events(path):
    """Pi emits the same assistant message in multiple event shapes. Count only message_end."""
    usage = Counter()
    tool_usage = Counter()
    requested = Counter()
    finished = {}
    nested = Counter()
    nested_status = Counter()
    nested_per_call = {}
    response_costs = []
    code_ids = set()
    errors = []
    responses = []
    settled = None
    final_text = ""
    nested_incomplete = retries = 0
    with path.open("rb") as stream:
        for line_number, line in enumerate(stream, 1):
            try:
                event = json.loads(line)
                kind = event["type"]
            except (ValueError, KeyError, TypeError) as exc:
                errors.append(f"Invalid JSONL record {line_number}: {exc}")
                continue
            try:
                if kind == "agent_start":
                    settled = None
                elif kind == "agent_settled":
                    settled = event.get("aborted")
                elif kind == "auto_retry_start":
                    retries += 1
                elif kind == "tool_execution_end":
                    call_id = event["toolCallId"]
                    finished[call_id] = {"name": event["toolName"], "error": event["isError"]}
                elif kind == "message_end":
                    msg = event["message"]
                    if msg["role"] == "assistant":
                        responses.append({key: msg.get(key) for key in
                                          ("provider", "model", "thinkingLevel", "stopReason", "errorMessage")})
                        for key in ("input", "cacheRead", "cacheWrite", "output"):
                            usage[key] += msg["usage"][key]
                        cost = msg["usage"].get("cost", {})
                        if isinstance(cost.get("total"), (int, float)):
                            response_costs.append((cost["total"], cost.get("totalFromProvider") is True))
                        blocks = msg["content"]
                        final_text = "".join(b["text"] for b in blocks if b["type"] == "text")
                        for block in blocks:
                            if block["type"] == "toolCall":
                                requested[block["name"]] += 1
                                if block["name"] == "codemode":
                                    code_ids.add(block["id"])
                    elif msg["role"] == "toolResult":
                        if msg.get("usage"):
                            for key in ("input", "cacheRead", "cacheWrite", "output"):
                                tool_usage[key] += msg["usage"][key]
                        if msg["toolName"] != "codemode":
                            continue
                        trace = msg.get("nestedCalls", {})
                        nested_incomplete += int(trace.get("complete") is False)
                        nested_per_call[msg["toolCallId"]] = len(trace.get("calls", []))
                        for call in trace.get("calls", []):
                            nested[call["name"]] += 1
                            nested_status[call["status"]] += 1
            except (KeyError, TypeError, AttributeError) as exc:
                errors.append(f"Invalid {kind!r} event at line {line_number}: {exc}")
    successful_code = sum(call_id in code_ids and call["name"] == "codemode" and not call["error"]
                          for call_id, call in finished.items())
    failures = Counter(call["name"] for call in finished.values() if call["error"])
    return {
        "assistant_responses": len(responses), "responses": responses,
        "tokens": dict(usage) if responses else None, "tool_reported_tokens": dict(tool_usage),
        "processed_input": usage["input"] + usage["cacheRead"] + usage["cacheWrite"] if responses else None,
        "requested_tools": dict(requested), "tool_errors": dict(failures),
        "codemode_requested": requested["codemode"], "codemode_succeeded": successful_code,
        "nested_tools": dict(nested), "nested_status": dict(nested_status),
        "codemode_nested_per_call": nested_per_call,
        "codemode_multi_call_scripts": sum(n > 1 for n in nested_per_call.values()),
        "assistant_cost_usd": sum(c[0] for c in response_costs)
        if responses and len(responses) == len(response_costs) else None,
        "provider_billed_responses": sum(c[1] for c in response_costs),
        "incomplete_nested_traces": nested_incomplete, "automatic_retries": retries,
        "settled": settled is False, "aborted": settled is True, "stream_errors": errors,
    }, final_text


def grade(dataset, output, answer):
    answer_path = output / "answer.json"
    answer_path.write_text(answer, encoding="utf-8")
    # A malformed or missing answer is still a scored failure for a completed run.
    result = subprocess.run(
        [sys.executable, str(dataset / "score.py"), str(answer_path), "--oracle", str(dataset / "oracle.json")],
        capture_output=True, text=True, timeout=20, check=False,
    )
    try:
        score = json.loads(result.stdout)
    except ValueError:
        if result.returncode != 2:
            raise RuntimeError(f"Scorer failed: {result.stderr.strip()}") from None
        total = len(json.loads((dataset / "oracle.json").read_text())["judgments"])
        score = {"exact": False, "correct": 0, "total": total, "invalid": ["Unparseable model output"]}
    if result.returncode not in (0, 1, 2) or "exact" not in score or "correct" not in score:
        raise RuntimeError(f"Invalid scorer response (exit {result.returncode})")
    write_json(output / "score.json", score)
    summary = {k: score[k] for k in ("exact", "correct", "total")}
    if "defects" in score:
        summary["defects"] = score["defects"]["counts"]
    return summary


def run_arm(options, pair, arm, work, output, config, prompt):
    # Work and state live separately from the oracle, traces and scoring code.
    case = work / "case"
    state = work / "state"
    for path in (case, state):
        if path.exists():
            shutil.rmtree(path)
    shutil.copytree(options.dataset / "case", case)
    state.mkdir()
    output.mkdir(mode=0o700)
    args = [*options.prefix, "--mode", "json", "--no-session", "--no-mcp",
            "--model", options.model, "--thinking", options.thinking,
            "--tools", "+codemode" if arm == "offered" else "-codemode", prompt]
    env = {**os.environ, "STUDIO_STATE_DIR": str(state), "STUDIO_CONFIG": str(config)}
    # Write directly to separate files so tool output cannot block on a full pipe.
    events = output / "events.jsonl"
    stderr = output / "stderr.txt"
    started = time.monotonic()
    failure = None
    with events.open("wb") as stdout, stderr.open("wb") as err:
        proc = subprocess.Popen(args, cwd=case, env=env, stdin=subprocess.DEVNULL,
                                stdout=stdout, stderr=err, start_new_session=True)
        try:
            proc.wait(timeout=options.timeout)
        except (subprocess.TimeoutExpired, KeyboardInterrupt) as exc:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()
            if isinstance(exc, KeyboardInterrupt):
                raise
            failure = "timeout"
    wall_ms = round((time.monotonic() - started) * 1000)
    record, answer = inspect_events(events)
    problems = list(record["stream_errors"])
    if failure:
        problems.append(failure)
    if proc.returncode:
        problems.append(f"Studio exited {proc.returncode}; see stderr.txt")
    if not record["settled"]:
        problems.append("No successful agent_settled event")
    messages = record["responses"]
    if not messages or messages[-1]["stopReason"] != "stop":
        problems.append("Missing final assistant stop response")
    # A legacy non-reasoning response may omit this field; mark that separately.
    record["unreported_thinking_responses"] = sum(m["thinkingLevel"] is None for m in messages)
    if any(f'{m["provider"]}/{m["model"]}' != options.model or
           (m["thinkingLevel"] or "off") != options.thinking for m in messages):
        problems.append("Observed provider, model or reasoning did not match the requested configuration")
    if arm == "baseline" and record["codemode_requested"]:
        problems.append("Baseline unexpectedly attempted codemode")
    if tree_hash(case) != options.case_hash:
        problems.append("Model-visible case changed")
    score = grade(options.dataset, output, answer) if not problems or answer else None
    record.update(pair=pair, arm=arm, wall_ms=wall_ms, exit_code=proc.returncode,
                  valid=not problems, problems=problems, score=None if problems else score,
                  incomplete_run_score=score if problems else None)
    write_json(output / "run.json", record)
    return record


def summarize(runs):
    report = {}
    for arm in ("baseline", "offered"):
        observed = [r for r in runs if r["arm"] == arm]
        valid = [r for r in observed if r["valid"]]
        report[arm] = {
            "runs": len(observed), "valid": len(valid),
            "incomplete": [{"pair": r["pair"], "problems": r["problems"],
                            "partial_score": r["incomplete_run_score"]} for r in observed if not r["valid"]],
            "exact": sum(r["score"]["exact"] for r in valid),
            "correct": [r["score"]["correct"] for r in valid],
            "defect_classifications_by_run": [r["score"].get("defects") for r in valid],
            "requested_codemode_runs": sum(r["codemode_requested"] > 0 for r in valid),
            "successful_codemode_runs": sum(r["codemode_succeeded"] > 0 for r in valid),
        }
    pairs = {}
    for run in runs:
        if run["valid"]:
            pairs.setdefault(run["pair"], {})[run["arm"]] = run
    matched = [p for p in pairs.values() if len(p) == 2]
    get_metrics = {
        "correct": lambda r: r["score"]["correct"],
        "assistant_responses": lambda r: r["assistant_responses"],
        "processed_input": lambda r: r["processed_input"],
        "uncached_input": lambda r: r["tokens"]["input"],
        "output_tokens": lambda r: r["tokens"]["output"],
        "wall_ms": lambda r: r["wall_ms"],
    }
    report["complete_pairs"] = len(matched)
    report["median_paired_delta_offered_minus_baseline"] = {
        key: statistics.median(value(p["offered"]) - value(p["baseline"]) for p in matched)
        if matched else None for key, value in get_metrics.items()
    }
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", type=Path, required=True, help="Contains case/, prompt.txt, oracle.json, score.py")
    parser.add_argument("--output", type=Path, required=True, help="New or empty local directory for traces and scores")
    parser.add_argument("--model", required=True, help="Exact provider/model ID")
    parser.add_argument("--thinking", default="medium")
    host = parser.add_mutually_exclusive_group()
    host.add_argument("--studio", default="studio", help="Studio launcher executable (default)")
    host.add_argument("--pi", help="Run a separately labeled, unmodified upstream Pi control")
    parser.add_argument("--pairs", type=int, default=3)
    parser.add_argument("--arm", choices=("both", "baseline", "offered"), default="both",
                        help="Run one arm per isolated host, or alternate both on one host")
    parser.add_argument("--timeout", type=float, default=300, help="Maximum seconds per run")
    parser.add_argument("--fixture-provider", action="store_true", help="Label controlled provider output as calibration only")
    options = parser.parse_args()
    if "/" not in options.model or not all(options.model.split("/", 1)):
        parser.error("--model must specify provider/model")
    if options.pairs < 1 or options.timeout <= 0:
        parser.error("Pairs and timeout must be positive")
    launcher = shutil.which(options.pi or options.studio)
    if not launcher:
        parser.error(f"Launcher not found: {options.pi or options.studio}")
    binary = str(Path(launcher).resolve())
    options.prefix = [binary] if options.pi else [binary, "lead", "--"]
    options.dataset = options.dataset.resolve()
    if not (options.dataset / "case").is_dir() or not all(
            (options.dataset / f).is_file() for f in ("prompt.txt", "oracle.json", "score.py")):
        parser.error("--dataset requires case/, prompt.txt, oracle.json and score.py")
    options.output = options.output.resolve()
    if options.output.is_relative_to(options.dataset):
        parser.error("--output must be outside the dataset")
    if options.output.exists() and (not options.output.is_dir() or any(options.output.iterdir())):
        parser.error("--output must be a new or empty directory")
    options.output.mkdir(parents=True, mode=0o700, exist_ok=True)
    options.case_hash = tree_hash(options.dataset / "case")
    prompt = (options.dataset / "prompt.txt").read_text(encoding="utf-8").strip()
    manifest = {
        "model": options.model, "thinking": options.thinking, "pairs": options.pairs, "arm": options.arm,
        "provider_kind": "controlled fixture" if options.fixture_provider else "configured model",
        "case_sha256": options.case_hash, "prompt_sha256": hashlib.sha256(prompt.encode()).hexdigest(),
        "oracle_sha256": hashlib.sha256((options.dataset / "oracle.json").read_bytes()).hexdigest(),
        "host": "upstream Pi" if options.pi else "Studio ordinary lead",
        "launcher": binary, "timeout_seconds": options.timeout,
    }
    write_json(options.output / "manifest.json", manifest)
    runs = []
    with tempfile.TemporaryDirectory(prefix="studio-codemode-") as temp:
        work = Path(temp)
        config = work / "config.json"
        config.write_text('{"personalMemory":{"enabled":false}}\n')
        for pair in range(1, options.pairs + 1):
            arms = ("baseline", "offered") if pair % 2 else ("offered", "baseline")
            if options.arm != "both":
                arms = (options.arm,)
            for arm in arms:
                dest = options.output / f"{pair:02}-{arm}"
                run = run_arm(options, pair, arm, work, dest, config, prompt)
                runs.append(run)
                summary = summarize(runs)
                write_json(options.output / "summary.json", summary)
                if run["valid"]:
                    score = run["score"]
                    print(f"{dest.name}: {score['correct']}/{score['total']} exact rows; "
                          f"{run['codemode_requested']} codemode requests", flush=True)
                else:
                    print(f"{dest.name}: {run['problems']}", flush=True)
    print(json.dumps(summary, indent=2))
    return 0 if all(r["valid"] for r in runs) else 1


if __name__ == "__main__":
    sys.exit(main())
