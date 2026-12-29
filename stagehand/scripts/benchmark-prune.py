#!/usr/bin/env python3
"""Compare two Stagehand binaries on an isolated, warm 22-worktree fixture."""
import argparse
import json
import os
from pathlib import Path
import statistics
import subprocess
import tempfile
import time


def benchmark(before: Path, after: Path, runs: int) -> None:
    with tempfile.TemporaryDirectory(prefix="stagehand-benchmark-") as temporary:
        root = Path(temporary).resolve()
        repo = root / "repo"
        repo.mkdir()
        config = root / "config.json"
        config.write_text('{"archive_cleanup":{"enabled":false}}\n')
        env = dict(
            os.environ,
            XDG_STATE_HOME=str(root / "state"),
            XDG_CACHE_HOME=str(root / "cache"),
            CODEX_HOME=str(root / "codex"),
            STAGEHAND_CONFIG=str(config),
            WORKTREE_CONFIG=str(config),
            GIT_AUTHOR_DATE="2000-01-01T00:00:00Z",
            GIT_COMMITTER_DATE="2000-01-01T00:00:00Z",
        )

        def run(*args: str) -> str:
            return subprocess.run(
                args, cwd=repo, env=env, check=True, capture_output=True, text=True
            ).stdout

        run("git", "init", "-q", "-b", "main")
        run("git", "config", "user.name", "Benchmark")
        run("git", "config", "user.email", "benchmark@example.invalid")
        (repo / ".gitignore").write_text(".worktrees/\n")
        (repo / "data").write_text("fixture\n")
        run("git", "add", ".")
        run("git", "commit", "-qm", "baseline")
        for index in range(17):
            run(str(before), "create", "--agent", "codex", "--owner-id", f"owner-{index}", "--json")
        for index in range(5):
            run("git", "worktree", "add", "-q", "--detach", f".worktrees/plain-{index}")
        (repo / ".worktrees/plain-0/data").write_text("dirty\n")
        run("git", "-C", ".worktrees/plain-1", "update-index", "--assume-unchanged", "data")
        run("git", "worktree", "lock", ".worktrees/plain-2")

        def decisions(binary: Path) -> dict:
            report = json.loads(run(str(binary), "prune", "-a", "0", "--json"))
            return {row["path"]: (row["action"], row["reason"]) for row in report["result"]["worktrees"]}

        expected = decisions(before)
        actual = decisions(after)
        if len(expected) != 22 or actual != expected:
            raise RuntimeError(f"prune decision mismatch: {expected!r} != {actual!r}")
        for binary in (before, after):
            run(str(binary), "prune", "-a", "0")  # warm disk-size cache
        samples: dict[str, list[float]] = {"before": [], "after": []}
        for _ in range(runs):
            for name, binary in (("before", before), ("after", after)):
                start = time.monotonic()
                run(str(binary), "prune", "-a", "0")
                samples[name].append(time.monotonic() - start)
        medians = {name: statistics.median(values) for name, values in samples.items()}
        print(json.dumps({"seconds": samples, "median": medians,
                          "speedup": medians["before"] / medians["after"],
                          "identical_decisions": len(expected)}, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path)
    parser.add_argument("after", type=Path)
    parser.add_argument("--runs", type=int, default=5)
    args = parser.parse_args()
    if args.runs < 1:
        parser.error("--runs must be positive")
    benchmark(args.before.resolve(), args.after.resolve(), args.runs)
