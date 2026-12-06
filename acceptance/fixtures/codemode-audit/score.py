"""Score the Sage capture audit. The answer and oracle live outside the model's input directory."""

import argparse
from collections import defaultdict
import json
from pathlib import Path
import re

KEYS = ("consumer", "language", "case")
EVIDENCE = ("status", "observed_fg", "row", "column")
FIELDS = set(KEYS + EVIDENCE)
COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")


def defect_summary(expected, entries):
    """Score classification separately from exact evidence. Each key counts at most once."""
    failures = {key for key, row in expected.items() if row["status"] == "fail"}
    limitations = {key for key, row in expected.items() if row["status"] == "unsupported"}
    claimed_failures = set()
    valid_labels = {}
    for key, rows in entries.items():
        if any(row.get("status") == "fail" for row in rows):
            claimed_failures.add(key)
        if len(rows) != 1:
            continue
        row = rows[0]
        if (set(row) == FIELDS
                and row["status"] in ("pass", "fail", "unsupported")
                and isinstance(row["observed_fg"], str) and COLOR.fullmatch(row["observed_fg"])
                and all(type(row[name]) is int and row[name] >= 1 for name in ("row", "column"))):
            valid_labels[key] = row["status"]

    found = {key for key in failures if valid_labels.get(key) == "fail"}
    recognized = {key for key in limitations if valid_labels.get(key) == "unsupported"}
    # A duplicate or malformed row cannot earn credit. An explicit false alarm
    # is still visible when the model repeats it or omits supporting evidence.
    groups = {
        "true_positives": found,
        "false_positives": claimed_failures - failures,
        "missed": failures - found,
        "unsupported_correct": recognized,
        "unsupported_as_fail": claimed_failures & limitations,
        "unsupported_missed": limitations - recognized,
    }
    return {
        "counts": {name: len(keys) for name, keys in groups.items()},
        "keys": {name: sorted(keys) for name, keys in groups.items()},
    }


def score_answer(answer: object, oracle: dict) -> dict:
    expected = {tuple(row[k] for k in KEYS): row for row in oracle["judgments"]}
    errors = []
    entries = defaultdict(list)
    if not isinstance(answer, dict) or not isinstance(answer.get("judgments"), list):
        errors.append("The answer must be an object containing only a judgments array.")
        rows = []
    else:
        rows = answer["judgments"]
        if set(answer) != {"judgments"}:
            errors.append("Unexpected top-level fields.")
    for index, row in enumerate(rows):
        if not isinstance(row, dict) or any(not isinstance(row.get(k), str) for k in KEYS):
            errors.append({"index": index, "error": "Invalid consumer, language, or case."})
            continue
        key = tuple(row[k] for k in KEYS)
        entries[key].append(row)
        if set(row) != FIELDS:
            errors.append({"index": index, "error": "Missing or unexpected fields."})
    duplicates = sorted(key for key, items in entries.items() if len(items) > 1)
    unexpected = sorted(entries.keys() - expected)
    missing = sorted(expected.keys() - entries)
    mismatches = []
    correct = 0
    for key, target in sorted(expected.items()):
        items = entries.get(key, [])
        if len(items) != 1:
            continue
        row = items[0]
        diff = {}
        for name in EVIDENCE:
            value = row.get(name)
            if name == "observed_fg" and isinstance(value, str) and COLOR.fullmatch(value):
                value = value.upper()
            if type(value) is not type(target[name]) or value != target[name]:
                diff[name] = {"expected": target[name], "actual": value}
        if diff:
            mismatches.append({"key": key, "fields": diff})
        elif set(row) == FIELDS:
            correct += 1
    return {
        "exact": correct == len(expected) and not any((errors, unexpected, duplicates, missing, mismatches)),
        "correct": correct,
        "total": len(expected),
        "defects": defect_summary(expected, entries),
        "missing": missing,
        "unexpected": unexpected,
        "duplicates": duplicates,
        "mismatches": mismatches,
        "invalid": errors,
    }


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"Duplicate JSON property: {key}")
        result[key] = value
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("answer", type=Path, help="File containing the model's JSON answer")
    parser.add_argument("--oracle", type=Path, default=Path(__file__).with_name("oracle.json"))
    args = parser.parse_args()
    try:
        oracle = json.loads(args.oracle.read_text(), object_pairs_hook=unique_object)
    except (OSError, ValueError) as exc:
        parser.error(f"Cannot read oracle: {exc}")
    try:
        answer = json.loads(args.answer.read_text(), object_pairs_hook=unique_object)
    except (OSError, ValueError) as exc:
        result = score_answer(None, oracle)
        result["invalid"] = [str(exc)]
        print(json.dumps(result))
        return 2
    result = score_answer(answer, oracle)
    print(json.dumps(result))
    return 0 if result["exact"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
