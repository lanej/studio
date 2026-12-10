//! Captured HTTP candidates support authored PR explanations, never inferred service topology.
use one_sheet::{
    model::{Acquired, Provenance},
    session,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    path::Path,
    process::{Command, Output},
};

fn capture(before: BTreeMap<String, String>, after: BTreeMap<String, String>) -> session::Analysis {
    session::create(Acquired {
        provenance: Provenance {
            url: "https://github.com/pr-flow-fixture/interactions/pull/1".into(),
            title: "Check availability before quoting".into(),
            repository: "pr-flow-fixture/interactions".into(),
            number: 1,
            base_sha: "a".repeat(40),
            head_sha: "b".repeat(40),
            merge_base_sha: "a".repeat(40),
            include_tests: false,
            changed_paths: after.keys().cloned().collect(),
        },
        before,
        after,
        renames: BTreeMap::new(),
        diagnostics: vec![],
    })
    .unwrap()
}
fn snapshot(root: &Path) -> BTreeMap<String, String> {
    fs::read_dir(root)
        .unwrap()
        .map(|entry| {
            let entry = entry.unwrap();
            (
                entry.file_name().into_string().unwrap(),
                fs::read_to_string(entry.path()).unwrap(),
            )
        })
        .collect()
}
fn cli(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_one-sheet"))
        .args(args)
        .env("PATH", "")
        .env("XDG_CACHE_HOME", "/nonexistent/pr-flow-cache")
        .output()
        .unwrap()
}
fn success(output: Output) -> Value {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}
fn write_json(path: &Path, value: &Value) {
    fs::write(
        path,
        format!("{}\n", serde_json::to_string_pretty(value).unwrap()),
    )
    .unwrap();
}

fn acceptance(language: &str) {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/interactions")
        .join(language);
    let analysis = capture(
        snapshot(&fixture.join("before")),
        snapshot(&fixture.join("after")),
    );
    let directory = root.join("analysis");
    session::save(&analysis, &directory).unwrap();
    let directory_arg = directory.to_str().unwrap();
    let candidates = success(cli(&["map", directory_arg, "--kind", "interactions"]));
    assert_eq!(candidates["total"], 2, "{language}: {candidates}");
    let records = candidates["records"].as_array().unwrap();
    let inventory = records
        .iter()
        .find(|n| {
            n["after"]["http"]["destination"]["text"]
                .as_str()
                .is_some_and(|s| s.contains("inventory.example"))
        })
        .unwrap();
    let pricing = records
        .iter()
        .find(|n| {
            n["after"]["http"]["destination"]["text"]
                .as_str()
                .is_some_and(|s| s.contains("pricing.example"))
        })
        .unwrap();
    assert_eq!(inventory["status"], "added");
    assert_eq!(pricing["status"], "retained");
    assert_eq!(inventory["after"]["http"]["method"], "GET");
    assert_eq!(inventory["after"]["http"]["destination"]["kind"], "literal");
    let page = success(cli(&[
        "map",
        directory_arg,
        "--kind",
        "interactions",
        "--limit",
        "1",
    ]));
    assert_eq!(page["records"].as_array().unwrap().len(), 1);
    assert_eq!(page["next_offset"], 1);
    let added = success(cli(&[
        "map",
        directory_arg,
        "--kind",
        "interactions",
        "--status",
        "added",
    ]));
    assert_eq!(added["total"], 1);
    let story = json!({"version":1,"analysis_id":analysis.analysis_id,"title":"Checkout now checks inventory before pricing", "nodes":[
        {"id":"receive","title":"Accept quote request","summary":"Start the checkout quote.","status":"context"},
        {"id":"availability","title":"Check availability","summary":"Ask Inventory before fetching a price.","status":"added"},
        {"id":"quote","title":"Return quote","summary":"Send the Pricing response back to the caller.","status":"context"},
        {"id":"inventory","kind":"participant","role":"external-service","title":"Inventory API","summary":"Availability lookup."},
        {"id":"pricing","kind":"participant","role":"external-service","title":"Pricing API","summary":"Existing quote provider."}
    ],"groups":[{"id":"checkout","title":"Checkout service","node_ids":["receive","availability","quote"]}],"edges":[
        {"from":"receive","to":"availability","role":"flow"},
        {"from":"availability","to":"quote","role":"flow"},
        {"from":"availability","to":"inventory","role":"flow","http_method":"GET","label":"/availability","status":"added","evidence_ids":[inventory["id"]]},
        {"from":"quote","to":"pricing","role":"flow","http_method":"GET","label":"/quote","status":"context","evidence_ids":[pricing["id"]]}
    ]});
    let request = root.join("story.json");
    write_json(&request, &story);
    for width in [782, 526, 294] {
        let output = root.join(format!("diagram-{width}"));
        let result = cli(&[
            "render",
            directory_arg,
            "--request",
            request.to_str().unwrap(),
            "--output",
            output.to_str().unwrap(),
            "--width",
            &width.to_string(),
        ]);
        if width == 294 && !result.status.success() {
            let error: Value = serde_json::from_slice(&result.stderr).unwrap();
            assert_eq!(error["error"]["code"], "diagram_too_wide");
            assert!(!output.exists());
            continue;
        }
        success(result);
        let layout: Value =
            serde_json::from_slice(&fs::read(output.join("layout.json")).unwrap()).unwrap();
        assert_eq!(layout["edge_font_size"], 14);
        let node_ids = |value: &Value| {
            value["nodes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|n| n["id"].clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(node_ids(&layout), node_ids(&story));
        let connections = |value: &Value| {
            value["edges"]
                .as_array()
                .unwrap()
                .iter()
                .map(|e| {
                    (
                        e["from"].clone(),
                        e["to"].clone(),
                        e["label"].as_str().unwrap_or("").to_owned(),
                        e["http_method"].clone(),
                    )
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(connections(&layout), connections(&story));
        let saved: Value =
            serde_json::from_slice(&fs::read(output.join("diagram.json")).unwrap()).unwrap();
        let authored_titles = |value: &Value| {
            value["nodes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|n| (n["id"].clone(), n["title"].clone()))
                .collect::<Vec<_>>()
        };
        assert_eq!(authored_titles(&saved), authored_titles(&story));
        assert_eq!(saved["groups"], story["groups"]);
        for node in layout["nodes"].as_array().unwrap() {
            if node["kind"] == "participant" {
                assert!(node["width"].as_f64().unwrap() <= 240.001);
            }
        }
        for node in layout["nodes"].as_array().unwrap() {
            assert_eq!(node["icon_bounds"]["width"], 16.);
        }
        let group = &layout["groups"][0];
        assert_eq!(group["header_font_size"], 16);
        assert_eq!(group["icon_bounds"]["width"], 16);
        for edge in layout["edges"].as_array().unwrap() {
            if edge["http_method"] == "GET" {
                let pill = &edge["http_pill"];
                let bounds = &edge["label_bounds"];
                assert!(pill["x"].as_f64().unwrap() >= bounds["x"].as_f64().unwrap());
                assert!(
                    pill["x"].as_f64().unwrap() + pill["width"].as_f64().unwrap()
                        <= bounds["x"].as_f64().unwrap()
                            + bounds["width"].as_f64().unwrap()
                            + 0.001
                );
                assert!(
                    pill["y"].as_f64().unwrap() + pill["height"].as_f64().unwrap()
                        <= bounds["y"].as_f64().unwrap()
                            + bounds["height"].as_f64().unwrap()
                            + 0.001
                );
            } else {
                assert!(edge["label_bounds"].is_null());
            }
        }
        let svg = fs::read_to_string(output.join("diagram.svg")).unwrap();
        let document = roxmltree::Document::parse(&svg).unwrap();
        assert!(
            document
                .descendants()
                .filter_map(|n| n.text())
                .any(|t| t.contains("added: GET /availability"))
        );
        assert_eq!(
            document
                .descendants()
                .filter(|n| n.attribute("data-http-method") == Some("GET"))
                .count(),
            2
        );
        assert_eq!(
            document
                .descendants()
                .filter(|n| n.attribute("data-role-icon").is_some())
                .count(),
            5
        );
        assert_eq!(
            document
                .descendants()
                .filter(|n| n.attribute("data-group-icon") == Some("package"))
                .count(),
            1
        );
        assert!(svg.contains(inventory["id"].as_str().unwrap()));
        let markdown = fs::read_to_string(output.join("diagram.md")).unwrap();
        assert!(markdown.contains("availability → inventory"));
        assert!(markdown.contains(&format!("/blob/{}/", "b".repeat(40))));
        if let Some(export) = std::env::var_os("ONE_SHEET_INTERACTIONS_OUTPUT") {
            let target = Path::new(&export).join(language);
            let rendered = target.join(format!("diagram-{width}"));
            fs::create_dir_all(&rendered).unwrap();
            for name in ["diagram.svg", "diagram.md", "diagram.json", "layout.json"] {
                fs::copy(output.join(name), rendered.join(name)).unwrap();
            }
            fs::create_dir_all(target.join("analysis")).unwrap();
            fs::copy(
                directory.join("analysis.json"),
                target.join("analysis/analysis.json"),
            )
            .unwrap();
            write_json(&target.join("interactions.json"), &candidates);
            write_json(&target.join("story.json"), &story);
        }
    }
    let mut invalid = story.clone();
    invalid["edges"][2]["evidence_ids"] = json!(["missing"]);
    write_json(&request, &invalid);
    let output = root.join("invalid");
    let result = cli(&[
        "render",
        directory_arg,
        "--request",
        request.to_str().unwrap(),
        "--output",
        output.to_str().unwrap(),
    ]);
    assert!(!result.status.success());
    assert!(!output.exists());
    let mut tampered: Value =
        serde_json::from_slice(&fs::read(directory.join("analysis.json")).unwrap()).unwrap();
    let fact = tampered["graph"]["detail"]["nodes"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find_map(|node| node["after"].get_mut("http"))
        .unwrap();
    fact["method"] = json!("TAMPERED");
    write_json(&directory.join("analysis.json"), &tampered);
    assert!(
        !cli(&["map", directory_arg, "--kind", "interactions"])
            .status
            .success()
    );
}
#[test]
fn python_service_interactions() {
    acceptance("python");
}
#[test]
fn go_service_interactions() {
    acceptance("go");
}
#[test]
fn rust_service_interactions() {
    acceptance("rust");
}
#[test]
fn typescript_service_interactions() {
    acceptance("typescript");
}
#[test]
fn tsx_service_interactions() {
    acceptance("tsx");
}

#[test]
fn legacy_capture_does_not_claim_absence_of_interactions() {
    let directory = concat!(env!("CARGO_MANIFEST_DIR"), "/examples/ky-retry/analysis");
    success(cli(&["map", directory]));
    let output = cli(&["map", directory, "--kind", "interactions"]);
    assert!(!output.status.success());
    let error: Value = serde_json::from_slice(&output.stderr).unwrap();
    assert_eq!(error["error"]["code"], "interaction_evidence_unavailable");
}

#[test]
fn http_candidates_require_supported_unshadowed_apis() {
    let files = BTreeMap::from([
        (
            "calls.py".into(),
            r#"import requests as client
from httpx import post as send
from requests import Request

def real(endpoint):
    client.get("https://python.example")
    send(endpoint)
    Request("GET", "https://builder.invalid")
    client.Session().get("https://session.invalid")
    fake.get("https://lookalike.invalid")

def shadow(client):
    client.get("https://shadow.invalid")

def matched(value):
    match value:
        case client:
            client.get("https://pattern.invalid")

def walrus():
    values = [(client := item) for item in things]
    client.get("https://walrus.invalid")

def assigned():
    client = fake
    client.get("https://assigned.invalid")
"#
            .into(),
        ),
        (
            "calls.go".into(),
            r#"package sample
import web "net/http"
func real(endpoint string) {
    web.Head(endpoint)
    web.PostForm("https://go.example", nil)
    web.NewRequest("GET", "https://builder.invalid", nil)
}
func shadow(web Client) { web.Get("https://shadow.invalid") }
func typed() { type web Custom; web.Get("https://type.invalid") }
func switched(value any) { switch web := value.(type) { case Custom: web.Get("https://switch.invalid") } }
"#
            .into(),
        ),
        (
            "calls.rs".into(),
            r#"use reqwest::{get as read};
async fn real(endpoint: &str) {
    read(endpoint).await;
    reqwest::get("https://rust.example").await;
    reqwest::Client::new().get("https://builder.invalid");
}
async fn shadow(read: Client) { read("https://shadow.invalid"); }
fn closure() { let f = |read| read("https://closure.invalid"); }
mod local {
    mod reqwest {}
    async fn shadow() { reqwest::get("https://local.invalid").await; }
}
"#
            .into(),
        ),
        (
            "calls.ts".into(),
            r#"import { get as load } from 'axios';
import request from 'node-fetch';
async function real(endpoint: string) {
    load('https://axios.example');
    request(endpoint, {method: 'post'});
    fetch('https://fetch.example');
    fetch(endpoint, {method: verb});
    fetch(endpoint, {...options});
    fetch(new Request('https://request.example', {method: 'POST'}));
    fetch(requestObject);
    client.get('https://wrapper.invalid');
}
function shadow(fetch: Client) { fetch('https://shadow.invalid'); }
function block() { const fetch = fake; fetch('https://block.invalid'); }
function loop() { for (const fetch of callbacks) { fetch('https://loop.invalid'); } }
function hoisted() { if (true) { var fetch = fake; } fetch('https://hoisted.invalid'); }
function varloop() { for (var fetch of callbacks) {} fetch('https://varloop.invalid'); }
"#
            .into(),
        ),
        (
            "calls.tsx".into(),
            r#"export function real() { return fetch('https://tsx.example', {method: 'PUT'}); }
export function shadow({fetch}: Client) { return fetch('https://shadow.invalid'); }
"#
            .into(),
        ),
        (
            "alias.ts".into(),
            "import fetch = custom.fetch; fetch('https://alias.invalid');".into(),
        ),
        (
            "mutated.ts".into(),
            "import http from 'axios';\nhttp.get = fake;\nhttp.get('https://mutated.invalid');"
                .into(),
        ),
        (
            "mutated-fetch.ts".into(),
            "({fetch} = callbacks); fetch('https://destructure.invalid');".into(),
        ),
        (
            "mutated.py".into(),
            "import requests\nrequests.get = fake\nrequests.get('https://mutated.invalid')\n"
                .into(),
        ),
    ]);
    let temporary = tempfile::tempdir().unwrap();
    let analysis = capture(BTreeMap::new(), files);
    session::save(&analysis, temporary.path()).unwrap();
    let result = success(cli(&[
        "map",
        temporary.path().to_str().unwrap(),
        "--kind",
        "interactions",
    ]));
    let records = result["records"].as_array().unwrap();
    assert_eq!(records.len(), 14, "{result:#}");
    assert!(
        records
            .iter()
            .all(|n| !n["after"]["http"]["destination"]["text"]
                .as_str()
                .unwrap()
                .contains(".invalid")),
        "{result:#}"
    );
    assert!(
        records
            .iter()
            .any(|n| n["after"]["http"]["method"] == "POST"
                && n["after"]["http"]["destination"]["text"] == "endpoint")
    );
    assert!(
        records
            .iter()
            .any(|n| n["after"]["http"]["method"].is_null()
                && n["after"]["http"]["destination"]["kind"] == "expression")
    );
    let request_inputs = records
        .iter()
        .filter(|n| {
            let target = n["after"]["http"]["destination"]["text"].as_str().unwrap();
            target.starts_with("new Request") || target == "requestObject"
        })
        .collect::<Vec<_>>();
    assert_eq!(request_inputs.len(), 2);
    for candidate in request_inputs {
        assert!(candidate["after"]["http"]["method"].is_null());
    }
    let filtered = success(cli(&[
        "map",
        temporary.path().to_str().unwrap(),
        "--kind",
        "interactions",
        "--path",
        "calls.go",
    ]));
    assert_eq!(filtered["total"], 2);
    assert!(
        filtered["records"]
            .as_array()
            .unwrap()
            .iter()
            .any(|n| n["after"]["http"]["method"] == "HEAD")
    );
}

#[test]
fn changed_removed_and_absent_http_evidence_remain_distinct() {
    let before = BTreeMap::from([("calls.py".into(), "import requests\ndef changed():\n    requests.get('https://before.example')\ndef removed():\n    requests.get('https://removed.example')\n".into())]);
    let after = BTreeMap::from([(
        "calls.py".into(),
        "import requests\ndef changed():\n    requests.get(destination)\n".into(),
    )]);
    let temporary = tempfile::tempdir().unwrap();
    let analysis = capture(before, after);
    session::save(&analysis, temporary.path()).unwrap();
    let result = success(cli(&[
        "map",
        temporary.path().to_str().unwrap(),
        "--kind",
        "interactions",
    ]));
    let records = result["records"].as_array().unwrap();
    assert_eq!(records.len(), 2);
    let changed = records.iter().find(|n| n["status"] == "changed").unwrap();
    assert_eq!(changed["before"]["http"]["destination"]["kind"], "literal");
    assert_eq!(
        changed["after"]["http"]["destination"]["kind"],
        "expression"
    );
    assert_eq!(
        changed["after"]["http"]["destination"]["text"],
        "destination"
    );
    let removed = records.iter().find(|n| n["status"] == "removed").unwrap();
    assert!(removed["after"].is_null());
    let empty = temporary.path().join("empty");
    session::save(&capture(BTreeMap::new(), BTreeMap::new()), &empty).unwrap();
    let result = success(cli(&[
        "map",
        empty.to_str().unwrap(),
        "--kind",
        "interactions",
    ]));
    assert_eq!(result["total"], 0);
}

#[test]
fn interaction_status_tracks_import_changes_without_reclassifying_code() {
    for (name, before_module, after_module, status) in [
        ("added", "./local", "axios", "added"),
        ("removed", "axios", "./local", "removed"),
    ] {
        let code = |module: &str| {
            format!(
                "import client from '{module}'; export function run() {{ return client.get('https://api.example'); }}"
            )
        };
        let analysis = capture(
            BTreeMap::from([("service.ts".into(), code(before_module))]),
            BTreeMap::from([("service.ts".into(), code(after_module))]),
        );
        let temporary = tempfile::tempdir().unwrap();
        session::save(&analysis, temporary.path()).unwrap();
        let result = success(cli(&[
            "map",
            temporary.path().to_str().unwrap(),
            "--kind",
            "interactions",
            "--status",
            status,
        ]));
        assert_eq!(result["total"], 1, "{name}: {result}");
        let record = &result["records"][0];
        assert_eq!(record["status"], status);
        let original = analysis
            .graph
            .detail
            .nodes
            .iter()
            .find(|n| n.id == record["id"].as_str().unwrap())
            .unwrap();
        assert_eq!(original.status, one_sheet::model::Status::Retained);
    }
}

#[test]
fn http_pills_wrap_without_reusing_change_status_color() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path();
    let analysis = capture(BTreeMap::new(), BTreeMap::new());
    session::save(&analysis, &root.join("analysis")).unwrap();
    let mut story = json!({"version":1,"analysis_id":analysis.analysis_id,"title":"HTTP method presentation","nodes":[
        {"id":"start","title":"Start quote"},
        {"id":"read","kind":"participant","title":"Inventory API"},
        {"id":"write","kind":"participant","title":"Quotes API"}
    ],"edges":[
        {"from":"start","to":"read","role":"flow","http_method":"GET","label":"/availability"},
        {"from":"start","to":"write","role":"flow","http_method":"POST","label":"Submit a quote with the supplied account","status":"added"}
    ]});
    write_json(&root.join("story.json"), &story);
    let output = root.join("output");
    success(cli(&[
        "render",
        root.join("analysis").to_str().unwrap(),
        "--request",
        root.join("story.json").to_str().unwrap(),
        "--output",
        output.to_str().unwrap(),
        "--width",
        "526",
        "--direction",
        "td",
    ]));
    let layout: Value =
        serde_json::from_slice(&fs::read(output.join("layout.json")).unwrap()).unwrap();
    let edges = layout["edges"].as_array().unwrap();
    let get = edges.iter().find(|e| e["http_method"] == "GET").unwrap();
    let post = edges.iter().find(|e| e["http_method"] == "POST").unwrap();
    assert_ne!(post["http_pill"]["color"], get["http_pill"]["color"]);
    assert!(
        post["label_bounds"]["height"].as_f64().unwrap()
            > get["label_bounds"]["height"].as_f64().unwrap()
    );
    let markdown = fs::read_to_string(output.join("diagram.md")).unwrap();
    assert!(
        markdown
            .lines()
            .next()
            .unwrap()
            .contains("GET /availability")
    );
    let svg = fs::read_to_string(output.join("diagram.svg")).unwrap();
    let document = roxmltree::Document::parse(&svg).unwrap();
    let pill = document
        .descendants()
        .find(|n| n.attribute("data-http-method") == Some("POST"))
        .unwrap();
    assert!(
        pill.descendants()
            .filter(|n| n.has_tag_name("path"))
            .all(|n| n.attribute("fill") != Some("#3fb950"))
    );
    assert!(
        document
            .descendants()
            .any(|n| n.has_tag_name("polyline") && n.attribute("stroke") == Some("#3fb950"))
    );
    story["edges"][1]["http_method"] = json!("<script>");
    write_json(&root.join("story.json"), &story);
    let invalid = root.join("invalid");
    let result = cli(&[
        "render",
        root.join("analysis").to_str().unwrap(),
        "--request",
        root.join("story.json").to_str().unwrap(),
        "--output",
        invalid.to_str().unwrap(),
    ]);
    assert!(!result.status.success());
    assert!(!invalid.exists());
}
