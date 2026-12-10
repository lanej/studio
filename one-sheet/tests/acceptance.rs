#![cfg(unix)]

//! Real CLI and Git acceptance fixtures. GitHub metadata/fetch are local adapters;
//! these fixtures establish static evidence behavior, not live GitHub integration.
use serde_json::{Value, json};
use std::fs;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::{Command, Stdio};

fn git(directory: &Path, arguments: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(directory)
        .args(arguments)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_AUTHOR_DATE", "2026-01-01T00:00:00Z")
        .env("GIT_COMMITTER_DATE", "2026-01-01T00:00:00Z")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {arguments:?}: {}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().into()
}

fn script(path: &Path, body: &str) {
    fs::write(path, body).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

fn copy_snapshot(source: &Path, destination: &Path) {
    for entry in fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let target = destination.join(entry.file_name());
        // Replacing the inode avoids same-size, same-timestamp Git stat cache hits.
        if target.exists() {
            fs::remove_file(&target).unwrap();
        }
        fs::copy(entry.path(), target).unwrap();
    }
}

fn write_json(directory: &Path, name: &str, value: &Value) {
    let mut text = serde_json::to_string_pretty(value).unwrap();
    text.push('\n');
    fs::write(directory.join(name), text).unwrap();
}

fn acceptance(language: &str, source_path: &str, helper_label: &str, relationship: &str) {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/acceptance")
        .join(language);
    let work = root.join("work");
    fs::create_dir(&work).unwrap();
    git(&work, &["init", "-q", "--initial-branch=main"]);
    git(&work, &["config", "user.name", "Acceptance Fixture"]);
    git(&work, &["config", "user.email", "fixture@example.invalid"]);
    copy_snapshot(&fixture.join("before"), &work);
    git(&work, &["add", "."]);
    git(&work, &["commit", "-qm", "before"]);
    let base = git(&work, &["rev-parse", "HEAD"]);
    copy_snapshot(&fixture.join("after"), &work);
    git(&work, &["add", "."]);
    git(&work, &["commit", "-qm", "after"]);
    let head = git(&work, &["rev-parse", "HEAD"]);
    let repository = format!("pr-flow-fixture/{language}");
    let cache = root.join("cache/pr-flow/repos").join(&repository);
    fs::create_dir_all(cache.parent().unwrap()).unwrap();
    git(
        root,
        &[
            "clone",
            "--bare",
            "--quiet",
            work.to_str().unwrap(),
            cache.to_str().unwrap(),
        ],
    );
    let real_git = Command::new("sh")
        .args(["-c", "command -v git"])
        .output()
        .unwrap();
    assert!(real_git.status.success());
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
  if [ -f "$FIXTURE_ROOT/offline" ]; then echo 'query attempted fetch' >&2; exit 1; fi
  exit 0
 fi
done
exec "$REAL_GIT" "$@"
"#,
    );
    script(
        &bin.join("gh"),
        r#"#!/bin/sh
if [ -f "$FIXTURE_ROOT/offline" ]; then echo 'query attempted gh' >&2; exit 1; fi
case "$*" in
 "pr view "*) cat "$FIXTURE_ROOT/meta.json" ;;
 *) echo 'unexpected gh command' >&2; exit 1 ;;
esac
"#,
    );
    let url = format!("https://github.com/{repository}/pull/1");
    write_json(
        root,
        "meta.json",
        &json!({
            "title":format!("Offline {language} acceptance fixture (no GitHub pull request)"),
            "url":url, "baseRefOid":base, "headRefOid":head
        }),
    );
    let path = std::env::join_paths(
        std::iter::once(bin).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
    )
    .unwrap();
    let invoke = |arguments: &[&str], input: Option<&Value>| -> Value {
        let mut child = Command::new(env!("CARGO_BIN_EXE_one-sheet"))
            .args(arguments)
            .env("PATH", &path)
            .env("REAL_GIT", &real_git)
            .env("FIXTURE_ROOT", root)
            .env("XDG_CACHE_HOME", root.join("cache"))
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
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
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{language} {arguments:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            output.stderr.is_empty(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice(&output.stdout).unwrap()
    };
    let directory = root.join("analysis");
    let directory_arg = directory.to_str().unwrap();
    let overview = invoke(&["analyze", &url, "--output", directory_arg], None);
    fs::write(root.join("offline"), "").unwrap();
    let nodes = invoke(&["map", directory_arg], None);
    let edges = invoke(&["map", directory_arg, "--kind", "edges"], None);
    assert!(nodes["next_offset"].is_null());
    assert!(edges["next_offset"].is_null());
    let records = nodes["records"].as_array().unwrap();
    let named = |label: &str| records.iter().find(|node| node["label"] == label).unwrap();
    let entry = named("run");
    let helper = named(helper_label);
    assert_eq!(entry["status"], "changed", "{language}");
    assert_eq!(helper["status"], "retained", "{language}");
    let request =
        json!({"seeds":[{"path":source_path,"symbol":"run"}], "direction":"callees", "depth":1});
    let focus = invoke(&["focus", directory_arg, "--request", "-"], Some(&request));
    assert!(
        focus["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|node| node["id"] == helper["id"])
    );
    let relations = focus["edges"].as_array().unwrap();
    assert!(
        relations.iter().any(|edge| edge["source"] == entry["id"]
            && edge["target"] == helper["id"]
            && edge["kind"] == relationship),
        "{language}: {relations:?}"
    );
    if relationship == "jsx-reference" {
        assert!(!relations.iter().any(|edge| edge["source"] == entry["id"]
            && edge["target"] == helper["id"]
            && edge["kind"] == "call"));
    }
    assert!(focus.get("detail").is_none());
    assert!(entry["after"]["path"].is_string());
    assert!(entry["after"].get("fingerprint").is_none());
    let verbose = invoke(
        &["focus", directory_arg, "--request", "-", "--verbose"],
        Some(&request),
    );
    let callback = verbose["detail"]["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|node| node["label"] == "callback" && node["kind"] == "call")
        .unwrap();
    assert!(callback["after"]["target"].is_null());
    assert_eq!(callback["after"]["resolution"], "unresolved");
    assert!(
        focus["diagnostics"]["records"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["message"].as_str().unwrap().contains("callback")),
        "{language}: {}",
        focus["diagnostics"]
    );
    let source = invoke(
        &[
            "source",
            directory_arg,
            "--revision",
            "after",
            "--path",
            source_path,
        ],
        None,
    );
    assert_eq!(
        source["text"],
        fs::read_to_string(fixture.join("after").join(source_path)).unwrap()
    );
    assert_eq!(source["sha"], head);
    // This is an authored explanation, intentionally smaller than the extracted map.
    let helper_summary = if relationship == "jsx-reference" {
        "Renders the supplied value."
    } else {
        "Returns the supplied value."
    };
    let start_line = entry["after"]["line"].as_u64().unwrap() as usize;
    let end_line = entry["after"]["end_line"].as_u64().unwrap() as usize;
    let excerpt_text = source["text"]
        .as_str()
        .unwrap()
        .lines()
        .skip(start_line - 1)
        .take(end_line - start_line + 1)
        .collect::<Vec<_>>()
        .join("\n");
    let story = json!({
        "version":1,
        "analysis_id":overview["analysis_id"],
        "title":format!("{language}: supplied value changes"),
        "nodes":[
            {"id":"entry","title":"Entry point","summary":"Changes the value supplied to the helper. Callback target remains unresolved.","status":"changed","evidence_ids":[entry["id"],callback["id"]],"excerpt":{"evidence_id":entry["id"],"revision":"after","start_line":start_line,"text":excerpt_text}},
            {"id":"helper","title":"Helper","summary":helper_summary,"status":"context","evidence_ids":[helper["id"]]}
        ],
        "edges":[
            {"from":"entry","to":"helper","kind":relationship,"label":if relationship == "jsx-reference" {"references component"} else {"calls"}}
        ]
    });
    let rendered = root.join("rendered");
    let render_metadata = invoke(
        &[
            "render",
            directory_arg,
            "--request",
            "-",
            "--output",
            rendered.to_str().unwrap(),
        ],
        Some(&story),
    );
    assert_eq!(render_metadata["analysis_id"], overview["analysis_id"]);
    let svg = fs::read_to_string(rendered.join("diagram.svg")).unwrap();
    let document = roxmltree::Document::parse(&svg).unwrap();
    let root = document.root_element();
    assert_eq!(root.tag_name().name(), "svg");
    let description = document
        .descendants()
        .filter(|n| n.has_tag_name("desc"))
        .filter_map(|n| n.text())
        .collect::<Vec<_>>()
        .join(" ");
    assert!(description.contains("Changes the value supplied to the helper."));
    assert!(description.contains("Callback target remains unresolved."));
    assert!(
        document.descendants().any(|n| n.has_tag_name("path")),
        "font outlines must be present"
    );
    assert!(
        !document.descendants().any(|n| n.has_tag_name("text")),
        "output must not depend on installed fonts"
    );
    let layout: Value =
        serde_json::from_slice(&fs::read(rendered.join("layout.json")).unwrap()).unwrap();
    let excerpt = &layout["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["id"] == "entry")
        .unwrap()["excerpt"];
    assert_eq!(excerpt["language"], language);
    let lines = excerpt["lines"].as_array().unwrap();
    assert!(
        lines
            .iter()
            .any(|line| line["highlights"]
                .as_array()
                .unwrap()
                .iter()
                .any(|span| span["color"] == "#79c0ff"
                    && &line["text"].as_str().unwrap()[span["start"].as_u64().unwrap() as usize
                        ..span["end"].as_u64().unwrap() as usize]
                        == "2")),
        "{language}: the changed argument must be highlighted as a number"
    );
    let panel = document
        .descendants()
        .find(|n| n.attribute("data-excerpt") == Some("true"))
        .unwrap();
    assert!(
        panel
            .descendants()
            .any(|n| n.has_tag_name("path") && n.attribute("fill") == Some("#79c0ff"))
    );
    assert!(
        panel
            .descendants()
            .any(|n| n.has_tag_name("path") && n.attribute("fill") == Some("#ff7b72"))
    );
    let markdown = fs::read_to_string(rendered.join("diagram.md")).unwrap();
    assert!(markdown.contains("diagram.svg"));
    assert!(markdown.contains(&format!(
        "https://github.com/{repository}/blob/{head}/{source_path}#L"
    )));
    assert!(markdown.contains(&format!(
        "https://github.com/{repository}/blob/{base}/{source_path}#L"
    )));
    let saved_story: Value =
        serde_json::from_slice(&fs::read(rendered.join("diagram.json")).unwrap()).unwrap();
    assert_eq!(saved_story["version"], story["version"]);
    assert_eq!(saved_story["analysis_id"], story["analysis_id"]);
    assert_eq!(saved_story["title"], story["title"]);
    assert_eq!(saved_story["nodes"], story["nodes"]);
    assert_eq!(saved_story["edges"], story["edges"]);
    let summary = json!({
        "language":language,
        "evidence_boundary":"Offline CLI acceptance over real local Git; GitHub metadata and fetch are fixture adapters. No live pull request exists at the illustrative URLs.",
        "analysis_id":overview["analysis_id"],
        "declarations":[{"label":"run","status":entry["status"]},{"label":helper_label,"status":helper["status"]}],
        "relationship":{"source":"run","target":helper_label,"kind":relationship},
        "callback_resolution":callback["after"]["resolution"],
        "source":{"path":source["path"],"revision":source["revision"],"text":source["text"]}
    });
    if let Some(output) = std::env::var_os("ONE_SHEET_ACCEPTANCE_OUTPUT") {
        let output = Path::new(&output).join(language);
        fs::create_dir_all(&output).unwrap();
        fs::copy(
            directory.join("analysis.json"),
            output.join("analysis.json"),
        )
        .unwrap();
        write_json(&output, "overview.json", &overview);
        write_json(&output, "map-nodes.json", &nodes);
        write_json(&output, "map-edges.json", &edges);
        write_json(&output, "focus-request.json", &request);
        write_json(&output, "focus.json", &focus);
        write_json(&output, "focus-verbose.json", &verbose);
        write_json(&output, "source.json", &source);
        write_json(&output, "summary.json", &summary);
        write_json(&output, "render-metadata.json", &render_metadata);
        for name in ["diagram.svg", "diagram.md", "diagram.json", "layout.json"] {
            fs::copy(rendered.join(name), output.join(name)).unwrap();
        }
    }
}

#[test]
fn python_pull_request_evidence() {
    acceptance("python", "main.py", "helper", "call");
}

#[test]
fn go_pull_request_evidence() {
    acceptance("go", "main.go", "helper", "call");
}

#[test]
fn rust_pull_request_evidence() {
    acceptance("rust", "main.rs", "helper", "call");
}

#[test]
fn typescript_pull_request_evidence() {
    acceptance("typescript", "main.ts", "helper", "call");
}

#[test]
fn tsx_pull_request_evidence() {
    acceptance("tsx", "main.tsx", "Helper", "jsx-reference");
}
