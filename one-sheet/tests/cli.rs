#![cfg(unix)]

use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::fs;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::{Command, Output, Stdio};

fn git(directory: &Path, arguments: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(directory)
        .args(arguments)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().into()
}

fn script(path: &Path, body: &str) {
    fs::write(path, body).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

fn success(output: Output) -> Value {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        output.stderr.is_empty(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

fn failure(output: Output) -> Value {
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    let value: Value = serde_json::from_slice(&output.stderr).unwrap();
    assert!(value["error"]["code"].is_string());
    assert!(value["error"]["message"].is_string());
    value
}

fn ids(records: &Value) -> BTreeSet<String> {
    records
        .as_array()
        .unwrap()
        .iter()
        .map(|record| record["id"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn capture_explore_refine_and_read_immutable_evidence() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path();
    let work = root.join("work");
    fs::create_dir(&work).unwrap();
    git(&work, &["init", "-q"]);
    git(&work, &["config", "user.name", "Fixture"]);
    git(&work, &["config", "user.email", "fixture@example.invalid"]);
    let before =
        "def leaf(x): return x\ndef helper(x): return leaf(x)\ndef run(): return helper(1)\n";
    let after =
        "def leaf(x): return x\ndef helper(x): return leaf(x)\ndef run(): return helper(2)\n";
    let types_before = "export interface Props { label: string }\nexport type Mode = 'compact';\nexport class Palette { label = 'default'; }\nexport function normalize(value: string): string { return value; }\n";
    let types_after = "export interface Props { label: string; tone?: string }\nexport type Mode = 'compact' | 'wide';\nexport class Palette { label = 'default'; }\nexport function normalize(value: string): string { return value; }\n";
    let tsx_before = "import type { Props } from './types';\nimport { normalize } from './types';\nexport const Badge = (props: Props) => <span>{normalize(props.label)}</span>;\nexport const View = () => <Badge label=\"before\" />;\n";
    let tsx_after = "import type { Props } from './types';\nimport { normalize } from './types';\nexport const Badge = (props: Props) => <span>{normalize(props.label)}</span>;\nexport const View = () => <Badge label=\"after\" />;\n";
    fs::write(work.join("core.py"), before).unwrap();
    fs::write(work.join("types.ts"), types_before).unwrap();
    fs::write(work.join("view.tsx"), tsx_before).unwrap();
    fs::write(
        work.join("caller.py"),
        "from core import run\ndef caller(): return run()\n",
    )
    .unwrap();
    git(&work, &["add", "."]);
    git(&work, &["commit", "-qm", "before"]);
    let base = git(&work, &["rev-parse", "HEAD"]);
    fs::write(work.join("core.py"), after).unwrap();
    fs::write(work.join("types.ts"), types_after).unwrap();
    fs::write(work.join("view.tsx"), tsx_after).unwrap();
    git(&work, &["add", "."]);
    git(&work, &["commit", "-qm", "after"]);
    let head = git(&work, &["rev-parse", "HEAD"]);
    let repository = root.join("cache/pr-flow/repos/fixture/project");
    fs::create_dir_all(repository.parent().unwrap()).unwrap();
    let cloned = Command::new("git")
        .args(["clone", "--bare", "--quiet"])
        .arg(&work)
        .arg(&repository)
        .output()
        .unwrap();
    assert!(cloned.status.success());
    let real_git = Command::new("sh")
        .args(["-c", "command -v git"])
        .output()
        .unwrap();
    let real_git = String::from_utf8(real_git.stdout)
        .unwrap()
        .trim()
        .to_owned();
    let bin = root.join("bin");
    fs::create_dir(&bin).unwrap();
    script(
        &bin.join("git"),
        r#"#!/bin/sh
for arg do
 if [ "$arg" = fetch ]; then
  if [ -f "$FIXTURE_ROOT/offline" ]; then printf 'query invoked git fetch\n' >&2; exit 1; fi
  exit 0
 fi
done
exec "$REAL_GIT" "$@"
"#,
    );
    script(
        &bin.join("gh"),
        r#"#!/bin/sh
if [ -f "$FIXTURE_ROOT/offline" ]; then printf 'query invoked gh\n' >&2; exit 1; fi
case "$*" in
 "pr view "*) cat "$FIXTURE_ROOT/meta.json" ;;
 *) printf 'unexpected gh invocation: %s\n' "$*" >&2; exit 1 ;;
esac
"#,
    );
    let metadata = json!({"title":"Explain changed argument", "url":"https://github.com/fixture/project/pull/1", "baseRefOid":base, "headRefOid":head});
    fs::write(root.join("meta.json"), metadata.to_string()).unwrap();
    let path = std::env::join_paths(
        std::iter::once(bin).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
    )
    .unwrap();
    let invoke = |arguments: &[&str], input: Option<&Value>| -> Output {
        let mut child = Command::new(env!("CARGO_BIN_EXE_one-sheet"))
            .args(arguments)
            .env("PATH", &path)
            .env("REAL_GIT", &real_git)
            .env("FIXTURE_ROOT", root)
            .env("XDG_CACHE_HOME", root.join("cache"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        if let Some(input) = input {
            child
                .stdin
                .take()
                .unwrap()
                .write_all(input.to_string().as_bytes())
                .unwrap();
        } else {
            drop(child.stdin.take());
        }
        child.wait_with_output().unwrap()
    };
    let directory = root.join("analysis");
    let directory = directory.to_str().unwrap();
    let overview = success(invoke(
        &[
            "analyze",
            "https://github.com/fixture/project/pull/1",
            "--output",
            directory,
        ],
        None,
    ));
    assert!(overview["analysis_id"].is_string());
    assert!(Path::new(directory).join("analysis.json").exists());
    assert!(!Path::new(directory).join("report.md").exists());
    assert!(!Path::new(directory).join("diagram.mmd").exists());
    fs::write(work.join("core.py"), "def replaced(): return 99\n").unwrap();
    git(&work, &["add", "."]);
    git(&work, &["commit", "-qm", "later"]);
    let mut later = metadata;
    later["headRefOid"] = json!(git(&work, &["rev-parse", "HEAD"]));
    fs::write(root.join("meta.json"), later.to_string()).unwrap();
    fs::write(root.join("offline"), "").unwrap();
    let map = success(invoke(&["map", directory], None));
    let nodes = map["records"].as_array().unwrap();
    let named = |name: &str| nodes.iter().find(|n| n["label"] == name).unwrap();
    assert_eq!(named("run")["status"], "changed");
    assert_eq!(named("caller")["status"], "retained");
    assert_eq!(named("helper")["status"], "retained");
    assert_eq!(named("Props")["kind"], "interface");
    assert_eq!(named("Props")["status"], "changed");
    assert_eq!(named("Mode")["kind"], "type");
    assert_eq!(named("Mode")["status"], "changed");
    assert_eq!(named("Palette")["kind"], "class");
    assert_eq!(named("Palette")["status"], "retained");
    assert_eq!(named("View")["status"], "changed");
    let run = named("run")["id"].as_str().unwrap();
    let helper = named("helper")["id"].as_str().unwrap();
    let caller = named("caller")["id"].as_str().unwrap();
    let leaf = named("leaf")["id"].as_str().unwrap();
    let request = json!({"seeds":[run]});
    let focused = success(invoke(
        &["focus", directory, "--request", "-"],
        Some(&request),
    ));
    assert_eq!(
        focused,
        success(invoke(
            &["focus", directory, "--request", "-"],
            Some(&request)
        ))
    );
    let focused_nodes = focused["nodes"].as_array().unwrap();
    assert!(focused_nodes.iter().any(|n| n["id"] == caller));
    assert!(focused_nodes.iter().any(|n| n["id"] == helper));
    assert!(!focused_nodes.iter().any(|n| n["id"] == leaf));
    let focus = |request: Value| {
        success(invoke(
            &["focus", directory, "--request", "-", "--verbose"],
            Some(&request),
        ))
    };
    let view = named("View")["id"].as_str().unwrap();
    let badge = named("Badge")["id"].as_str().unwrap();
    let normalize = named("normalize")["id"].as_str().unwrap();
    let components = focus(json!({"seeds":[view],"direction":"callees","depth":1}));
    assert_eq!(
        ids(&components["nodes"]),
        BTreeSet::from([view.to_owned(), badge.to_owned()])
    );
    let references = components["edges"].as_array().unwrap();
    assert!(references.iter().any(|edge| {
        edge["source"] == view
            && edge["target"] == badge
            && edge["kind"] == "jsx-reference"
            && edge["label"] == "references component"
    }));
    let component_calls = focus(json!({"seeds":[view],"direction":"callees","depth":2}));
    assert!(ids(&component_calls["nodes"]).contains(normalize));
    assert!(
        component_calls["edges"]
            .as_array()
            .unwrap()
            .iter()
            .any(|edge| {
                edge["source"] == badge && edge["target"] == normalize && edge["kind"] == "call"
            })
    );
    let props = named("Props")["id"].as_str().unwrap();
    let props_detail = focus(json!({"seeds":[props],"depth":0}));
    assert!(ids(&props_detail["detail"]["nodes"]).contains(props));
    // First isolate the changed declaration, then explore its two directions.
    let isolated = focus(json!({"seeds":[run],"depth":0}));
    assert_eq!(ids(&isolated["nodes"]), BTreeSet::from([run.to_owned()]));
    let callers = focus(json!({"seeds":[run],"direction":"callers","depth":2}));
    assert_eq!(
        ids(&callers["nodes"]),
        BTreeSet::from([caller.to_owned(), run.to_owned()])
    );
    let callees = focus(json!({"seeds":[run],"direction":"callees","depth":1}));
    assert_eq!(
        ids(&callees["nodes"]),
        BTreeSet::from([run.to_owned(), helper.to_owned()])
    );
    let deeper = focus(json!({"seeds":[run],"direction":"callees","depth":2}));
    assert_eq!(
        ids(&deeper["nodes"]),
        BTreeSet::from([run.to_owned(), helper.to_owned(), leaf.to_owned()])
    );
    let included =
        focus(json!({"seeds":[caller],"include":[helper],"direction":"callees","depth":1}));
    assert_eq!(
        ids(&included["nodes"]),
        BTreeSet::from([caller.to_owned(), run.to_owned(), helper.to_owned()])
    );
    let refinement = json!({"seeds":[run],"include":[caller],"exclude":[helper],"depth":2});
    let request_path = root.join("focus.json");
    fs::write(&request_path, refinement.to_string()).unwrap();
    let refined = success(invoke(
        &[
            "focus",
            directory,
            "--request",
            request_path.to_str().unwrap(),
        ],
        None,
    ));
    assert!(
        refined["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|n| n["id"] == caller)
    );
    assert!(
        !refined["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|n| n["id"] == helper)
    );
    assert!(!ids(&refined["nodes"]).contains(leaf));
    // Consume independently paginated syntax nodes and relationships; endpoints
    // can belong to a different page, but no evidence may disappear between pages.
    let mut node_ids = BTreeSet::new();
    let mut offset = 0;
    loop {
        let page = focus(
            json!({"seeds":[run],"direction":"callees","depth":2,"detail_limit":1,"detail_offset":offset}),
        );
        assert_eq!(page["detail"]["nodes"].as_array().unwrap().len(), 1);
        node_ids.extend(ids(&page["detail"]["nodes"]));
        match page["detail"]["next_offset"].as_u64() {
            Some(next) => offset = next,
            None => break,
        }
    }
    assert_eq!(node_ids, ids(&deeper["detail"]["nodes"]));
    let mut edge_ids = BTreeSet::new();
    let mut edge_offset = 0;
    loop {
        let page = focus(
            json!({"seeds":[run],"direction":"callees","depth":2,"detail_limit":1,"detail_edge_limit":1,"detail_edge_offset":edge_offset}),
        );
        assert_eq!(page["detail"]["edges"].as_array().unwrap().len(), 1);
        edge_ids.extend(ids(&page["detail"]["edges"]));
        match page["detail"]["next_edge_offset"].as_u64() {
            Some(next) => edge_offset = next,
            None => break,
        }
    }
    assert_eq!(edge_ids, ids(&deeper["detail"]["edges"]));
    let source = success(invoke(
        &[
            "source",
            directory,
            "--revision",
            "after",
            "--path",
            "core.py",
        ],
        None,
    ));
    assert_eq!(source["text"], after);
    let source = success(invoke(
        &[
            "source",
            directory,
            "--revision",
            "before",
            "--path",
            "core.py",
        ],
        None,
    ));
    assert_eq!(source["text"], before);
    let source = success(invoke(
        &[
            "source",
            directory,
            "--revision",
            "after",
            "--path",
            "view.tsx",
        ],
        None,
    ));
    assert_eq!(source["text"], tsx_after);
    let unknown = failure(invoke(
        &["focus", directory, "--request", "-"],
        Some(&json!({"seeds":["unknown"]})),
    ));
    assert_eq!(unknown["error"]["code"], "unknown_ids");
    let conflict = failure(invoke(
        &["focus", directory, "--request", "-"],
        Some(&json!({"seeds":[run],"exclude":[run]})),
    ));
    assert_eq!(conflict["error"]["code"], "conflicting_ids");
    let too_large = failure(invoke(
        &["focus", directory, "--request", "-"],
        Some(&json!({"seeds":[run],"limit":1})),
    ));
    assert_eq!(too_large["error"]["code"], "focus_too_large");
    assert_eq!(too_large["error"]["details"]["selected_nodes"], 3);
    failure(invoke(&["map", directory, "--limit", "1001"], None));
    failure(invoke(
        &[
            "source",
            directory,
            "--revision",
            "after",
            "--path",
            "core.py",
            "--line-count",
            "401",
        ],
        None,
    ));
    failure(invoke(&["publish", directory], None));
    fs::write(&request_path, "not json").unwrap();
    let invalid = failure(invoke(
        &[
            "focus",
            directory,
            "--request",
            request_path.to_str().unwrap(),
        ],
        None,
    ));
    assert_eq!(invalid["error"]["code"], "invalid_request");
    fs::write(&request_path, vec![b' '; 1_000_001]).unwrap();
    let oversized = failure(invoke(
        &[
            "focus",
            directory,
            "--request",
            request_path.to_str().unwrap(),
        ],
        None,
    ));
    assert_eq!(oversized["error"]["code"], "invalid_request");
    let saved = Path::new(directory).join("analysis.json");
    let mut unsupported: Value = serde_json::from_slice(&fs::read(&saved).unwrap()).unwrap();
    unsupported["schema_version"] = json!(0);
    fs::write(saved, unsupported.to_string()).unwrap();
    let stale = failure(invoke(&["map", directory], None));
    assert_eq!(stale["error"]["code"], "unsupported_schema");
}

#[test]
fn agent_selects_compact_ky_evidence_and_can_inspect_its_limits() {
    let directory = Path::new(env!("CARGO_MANIFEST_DIR")).join("examples/ky-retry/analysis");
    let directory = directory.to_str().unwrap();
    let invoke = |arguments: &[&str], request: Option<Value>| {
        let mut child = Command::new(env!("CARGO_BIN_EXE_one-sheet"))
            .args(arguments)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        if let Some(request) = request {
            child
                .stdin
                .take()
                .unwrap()
                .write_all(request.to_string().as_bytes())
                .unwrap();
        } else {
            drop(child.stdin.take());
        }
        child.wait_with_output().unwrap()
    };
    let filtered = success(invoke(
        &[
            "map",
            directory,
            "--path",
            "source/core/Ky.ts",
            "--status",
            "changed",
            "--limit",
            "1",
        ],
        None,
    ));
    assert!(filtered["total"].as_u64().unwrap() > 1);
    assert_eq!(filtered["records"].as_array().unwrap().len(), 1);
    assert_eq!(filtered["next_offset"], 1);
    assert_eq!(filtered["records"][0]["status"], "changed");
    assert_eq!(filtered["records"][0]["after"]["path"], "source/core/Ky.ts");
    let ambiguous = failure(invoke(
        &["focus", directory, "--request", "-"],
        Some(json!({"seeds":[{"symbol":"constructor"}],"depth":0})),
    ));
    assert_eq!(ambiguous["error"]["code"], "ambiguous_selector");
    assert_eq!(ambiguous["error"]["details"]["total"], 6);
    let resolved = success(invoke(
        &["focus", directory, "--request", "-"],
        Some(
            json!({"seeds":[{"symbol":"constructor","path":"source/errors/ForceRetryError.ts"}],"depth":0}),
        ),
    ));
    assert_eq!(resolved["counts"]["selected_nodes"], 1);
    let selectors = json!([
        {"path":"source/core/Ky.ts","symbol":"function_"},
        {"path":"source/core/constants.ts","symbol":"retry"},
        {"path":"source/errors/ForceRetryError.ts","symbol":"ForceRetryError"},
        {"path":"source/core/Ky.ts","symbol":"#calculateRetryDelay"},
        {"path":"source/core/Ky.ts","symbol":"#retry"},
        {"path":"source/core/Ky.ts","symbol":"#assignRequest"},
        {"path":"source/core/Ky.ts","symbol":"#wrapRequestWithUploadProgress"}
    ]);
    let mut request = json!({"seeds":selectors,"depth":0});
    let output = invoke(
        &["focus", directory, "--request", "-"],
        Some(request.clone()),
    );
    assert!(
        output.stdout.len() < 16 * 1024,
        "compact evidence exceeded the agent budget"
    );
    let compact = success(output);
    assert_eq!(compact["counts"]["selected_nodes"], 7);
    assert_eq!(compact["edges"].as_array().unwrap().len(), 1);
    assert!(compact.get("detail").is_none());
    assert!(
        compact["diagnostics"]["elsewhere_in_selected_files"]
            .as_u64()
            .unwrap()
            > 0
    );
    assert_eq!(compact["diagnostics"]["analysis_total"], 509);
    assert_eq!(compact["diagnostics"]["next_offset"], 20);
    let mut diagnostics = compact["diagnostics"]["records"]
        .as_array()
        .unwrap()
        .clone();
    let mut next = compact["diagnostics"]["next_offset"].as_u64();
    while let Some(offset) = next {
        request["diagnostics_offset"] = json!(offset);
        let page = success(invoke(
            &["focus", directory, "--request", "-"],
            Some(request.clone()),
        ));
        diagnostics.extend(
            page["diagnostics"]["records"]
                .as_array()
                .unwrap()
                .iter()
                .cloned(),
        );
        next = page["diagnostics"]["next_offset"].as_u64();
    }
    assert_eq!(
        diagnostics.len() as u64,
        compact["diagnostics"]["total"].as_u64().unwrap()
    );
    assert!(diagnostics.iter().any(|d| d["revision"] == "after"
        && d["line"] == 389
        && d["message"] == "Call target unresolved: this.#calculateRetryDelay"));
    assert!(
        !diagnostics.iter().any(|d| d["revision"] == "after"
            && d["path"] == "source/core/Ky.ts"
            && d["line"] == 111)
    );
    let verbose = success(invoke(
        &["focus", directory, "--request", "-", "--verbose"],
        Some(request.clone()),
    ));
    assert_eq!(verbose["analysis_id"], compact["analysis_id"]);
    assert_eq!(ids(&verbose["nodes"]), ids(&compact["nodes"]));
    assert_eq!(verbose["detail"]["total_nodes"], 121);
    assert!(verbose["nodes"][0]["after"]["fingerprint"].is_string());
    assert!(
        verbose["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["revision"] == "after" && d["line"] == 111)
    );
    // Exact selectors also work in include/exclude; include does not expand traversal.
    let refined = success(invoke(
        &["focus", directory, "--request", "-"],
        Some(json!({
            "seeds":[{"symbol":"function_","owner":"typescript:source/core/Ky.ts::Ky::create::function_"}],
            "include":[{"path":"source/core/constants.ts"}],
            "exclude":[{"symbol":"ForceRetryError"}],"depth":1,"direction":"callees"
        })),
    ));
    assert!(
        refined["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|n| n["label"] == "retry")
    );
    assert!(
        !refined["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|n| n["label"] == "ForceRetryError")
    );
    let unmatched = failure(invoke(
        &["focus", directory, "--request", "-"],
        Some(json!({"seeds":[{"path":"missing.ts"}]})),
    ));
    assert_eq!(unmatched["error"]["code"], "unmatched_selector");
    let conflict = failure(invoke(
        &["focus", directory, "--request", "-"],
        Some(json!({"seeds":[{"symbol":"retry"}],"exclude":["d233f6ff957ed7b5e"]})),
    ));
    assert_eq!(conflict["error"]["code"], "conflicting_ids");
}

#[test]
fn one_sheet_cli_exposes_the_new_name_and_commands() {
    let cli = env!("CARGO_BIN_EXE_one-sheet");
    let version = Command::new(cli).arg("--version").output().unwrap();
    assert!(version.status.success());
    assert!(
        String::from_utf8(version.stdout)
            .unwrap()
            .starts_with("one-sheet ")
    );
    let help = Command::new(cli)
        .args(["analyze", "--help"])
        .output()
        .unwrap();
    assert!(help.status.success());
    let help = String::from_utf8(help.stdout).unwrap();
    assert!(help.contains("one-sheet analyze") && help.contains("one-sheet-analysis"));
    let style = Command::new(cli).arg("style").output().unwrap();
    assert!(style.status.success());
    let style: Value = serde_json::from_slice(&style.stdout).unwrap();
    assert_eq!(style["guidance_command"], "one-sheet style");
    assert!(
        style["render_command"]
            .as_str()
            .unwrap()
            .starts_with("one-sheet render ")
    );
}
