"""Rebuild the native capture fixture from the pinned dotfiles GitHub Actions ZIP."""

import argparse
import hashlib
import json
from itertools import groupby
from pathlib import Path
import tomllib
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parent
REVISION = "148806fb50fb9c3ca0bc9fa2c2ed7705a51a3ef3"
ARCHIVE_SHA256 = "d94f68f3905d7cb66439cda3c05b3e53961ade6ef70cc886ed9fe698d96114f2"
ARTIFACT_URL = "https://github.com/lanej/dotfiles/actions/runs/47258865648/artifacts/15805287938"
CONSUMERS = ("neovim-treesitter", "bat", "lumis")
LANGUAGES = ("json", "toml", "yaml")
CASES = ("field-key", "quoted-key", "string")
STYLE_FIELDS = ("fg", "bg", "bold", "italics", "underscore", "reverse")


def write_json(path, data):
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")


def compact_grid(raw_grid, consumer, language, version):
    rows = []
    palette = []
    for row in raw_grid:
        runs = []
        for style, cells in groupby(row, key=lambda cell: tuple(cell[key] for key in STYLE_FIELDS)):
            values = []
            for cell in cells:
                if set(cell) != {"data", *STYLE_FIELDS} or len(cell["data"]) != 1:
                    raise ValueError("Unexpected original cell schema")
                values.append(cell["data"])
            if style not in palette:
                palette.append(style)
            runs.append([palette.index(style), "".join(values)])
        rows.append(runs)
    # Keep each full-width row together. The data can be read line by line or as JSON.
    header = {
        "consumer": consumer,
        "language": language,
        "version": version,
        "styles": [dict(zip(STYLE_FIELDS, style)) for style in palette],
    }
    lines = [json.dumps(header, ensure_ascii=False, indent=2).removesuffix("\n}") + ',\n  "rows": [']
    lines.extend("  " + json.dumps(row, ensure_ascii=False) + ("," if i + 1 < len(rows) else "")
                 for i, row in enumerate(rows))
    lines.append("  ]\n}")
    return "\n".join(lines) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--out", type=Path, default=ROOT)
    args = parser.parse_args()
    if hashlib.sha256(args.archive.read_bytes()).hexdigest() != ARCHIVE_SHA256:
        parser.error("Archive does not match the frozen GitHub Actions artifact")
    out = args.out
    visible = out / "case"
    capture_dir = visible / "captures"
    capture_dir.mkdir(parents=True, exist_ok=True)
    with ZipFile(args.archive) as z:
        audit = json.loads(z.read("syntax-audit.json"))
        source = audit["source"]
        if source["revision"] != REVISION or source["working_tree_dirty"]:
            raise ValueError("Unexpected capture revision")
        contract = tomllib.loads(z.read("syntax-cases.toml").decode())
        colors = json.loads(z.read("colors.json"))["roles"]
        selected = [item for item in contract["cases"] if item["id"] in CASES]
        # Include only applicable, pre-existing versioned rules. Do not derive a rule from the observed cases.
        limits = [item for item in contract["limitations"]
                  if item["consumer"] in CONSUMERS and item["case"] in CASES
                  and set(item["languages"]).intersection(LANGUAGES)]
        roles = sorted({item["role"] for item in selected} | {item["fallback_role"] for item in limits})
        visible_contract = {
            "consumers": CONSUMERS,
            "languages": LANGUAGES,
            "roles": {role: colors[role] for role in roles},
            "default_foreground": colors["text"],
            "default_background": colors["surface"],
            "cases": selected,
            "limitations": limits,
        }
        write_json(visible / "contract.json", visible_contract)
        for consumer in CONSUMERS:
            version = source["versions"]["neovim" if consumer.startswith("neovim-") else consumer]
            for language in LANGUAGES:
                name = f"{consumer}-{language}"
                grid = json.loads(z.read(f"{name}.grid.json"))
                (capture_dir / f"{name}.json").write_text(compact_grid(grid, consumer, language, version))
        judgments = []
        for row in audit["results"]:
            if row["consumer"] not in CONSUMERS or row["case"] not in CASES or row["language"] not in LANGUAGES:
                continue
            foregrounds = row["observed"]["foregrounds"]
            if len(foregrounds) != 1:
                raise ValueError("The selected case uses multiple observed foreground colors")
            judgments.append({
                "consumer": row["consumer"], "language": row["language"], "case": row["case"],
                "status": row["status"], "observed_fg": foregrounds[0], "row": row["observed"]["row"],
                "column": row["observed"]["cells"][0]["column"],
            })
        if len({(j["consumer"], j["language"], j["case"]) for j in judgments}) != 27 or len(judgments) != 27:
            raise ValueError("Incomplete historical oracle")
        write_json(out / "oracle.json", {
            "provenance": dict(source, artifact_url=ARTIFACT_URL, archive_sha256=ARCHIVE_SHA256,
                               oracle_member="syntax-audit.json"),
            "judgments": judgments,
        })


if __name__ == "__main__":
    main()
