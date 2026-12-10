//! Reader-facing semantics and inline code use the real offline renderer.
use serde_json::{Value, json};
use std::{
    fs,
    path::Path,
    process::{Command, Output},
};

fn render(root: &Path, name: &str, story: &Value) -> Output {
    let request = root.join(format!("{name}.json"));
    fs::write(&request, serde_json::to_vec(story).unwrap()).unwrap();
    Command::new(env!("CARGO_BIN_EXE_one-sheet"))
        .args([
            "render",
            concat!(env!("CARGO_MANIFEST_DIR"), "/examples/ky-retry/analysis"),
            "--request",
            request.to_str().unwrap(),
            "--output",
            root.join(name).to_str().unwrap(),
        ])
        .env("PATH", "")
        .env("XDG_CACHE_HOME", root.join("no-cache"))
        .output()
        .unwrap()
}
fn story() -> Value {
    json!({"version":1,"analysis_id":"3bb782bea0c46f9a72d53bce6b1ab9232a0e2199ec0b258818f40aa2091e4d08","title":"Request flow","nodes":[],"edges":[]})
}

#[test]
fn function_and_type_references_render_as_measured_inline_code() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path();
    let mut story = story();
    story["title"] = json!("A `Client` request");
    story["nodes"] = json!([
        {"id":"client","title":"Call `Client`","summary":"Call `client_send()` and inspect `Response`.","role":"logic","status":"changed"},
        {"id":"response","title":"Inspect `Response`","summary":"Keep `reason_code` for the caller."}
    ]);
    story["groups"] = json!([{"id":"scope","title":"`UniqueBoundaryType` boundary","node_ids":["client","response"]}]);
    story["edges"] = json!([{"from":"client","to":"response","role":"flow","label":"calls `client.calculateRetryDelay()`"}]);
    let output = render(root, "code", &story);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let svg = fs::read_to_string(root.join("code/diagram.svg")).unwrap();
    let doc = roxmltree::Document::parse(&svg).unwrap();
    let code: Vec<_> = doc
        .descendants()
        .filter(|n| n.attribute("data-inline-code").is_some())
        .collect();
    assert!(code.len() >= 7);
    assert!(
        code.iter()
            .all(|n| n.descendants().any(|p| p.has_tag_name("rect"))
                && n.descendants().any(|p| p.has_tag_name("path")))
    );
    let description = doc
        .descendants()
        .find(|n| n.attribute("id") == Some("diagram-description"))
        .unwrap()
        .text()
        .unwrap();
    assert!(description.contains("client_send()") && !description.contains('`'));
    assert!(description.contains("UniqueBoundaryType boundary"));
    assert_eq!(
        doc.descendants()
            .find(|n| n.attribute("id") == Some("diagram-title"))
            .unwrap()
            .text(),
        Some("A Client request")
    );
    let saved: Value =
        serde_json::from_slice(&fs::read(root.join("code/diagram.json")).unwrap()).unwrap();
    assert_eq!(saved["nodes"][0]["summary"], story["nodes"][0]["summary"]);
    let layout: Value =
        serde_json::from_slice(&fs::read(root.join("code/layout.json")).unwrap()).unwrap();
    assert_eq!(layout["font"]["code_family"], "Monaspace Neon Frozen");
    let markdown = fs::read_to_string(root.join("code/diagram.md")).unwrap();
    assert!(markdown.contains("client\\_send()"));
    assert!(markdown.contains("UniqueBoundaryType boundary"));
    assert!(svg.contains("code-font-license") && !svg.contains("<text"));
}

#[test]
fn semantic_edges_preserve_evidence_and_show_branches_returns_and_references() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path();
    let mut story = story();
    story["nodes"] = json!([
        {"id":"start","title":"Request"},{"id":"check","title":"Retry allowed?"},
        {"id":"retry","title":"Another attempt"},{"id":"finish","title":"Finish"}
    ]);
    story["edges"] = json!([
        {"from":"start","to":"check","kind":"conceptual","role":"flow","label":"response"},
        {"from":"check","to":"retry","kind":"conceptual","role":"branch","label":"allowed"},
        {"from":"check","to":"finish","kind":"conceptual","role":"branch","label":"denied"},
        {"from":"retry","to":"start","kind":"conceptual","role":"retry","label":"next attempt"},
        {"from":"start","to":"finish","kind":"call","role":"reference","label":"schema"}
    ]);
    let output = render(root, "edges", &story);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let svg = fs::read_to_string(root.join("edges/diagram.svg")).unwrap();
    let doc = roxmltree::Document::parse(&svg).unwrap();
    let paths: Vec<_> = doc
        .descendants()
        .filter(|n| n.has_tag_name("polyline"))
        .collect();
    assert_eq!(paths.len(), 5);
    assert!(
        paths[..4]
            .iter()
            .all(|p| p.attribute("stroke-dasharray").is_none())
    );
    assert_eq!(paths[4].attribute("stroke-dasharray"), Some("2 4"));
    assert_eq!(
        paths[4].attribute("marker-end"),
        Some("url(#reference-arrow)")
    );
    assert!(svg.contains("reference; static call"));
    let layout: Value =
        serde_json::from_slice(&fs::read(root.join("edges/layout.json")).unwrap()).unwrap();
    assert_eq!(layout["edges"][0]["kind"], "conceptual");
    assert_eq!(layout["edges"][0]["role"], "flow");
    let retry = layout["edges"][3]["points"].as_array().unwrap();
    assert!(
        retry.first().unwrap()["y"].as_f64().unwrap()
            > retry.last().unwrap()["y"].as_f64().unwrap(),
        "retry should return to the earlier stage"
    );
    story["edges"][1]["label"] = json!("");
    let output = render(root, "missing-outcome", &story);
    assert!(!output.status.success());
    assert!(!root.join("missing-outcome").exists());
    let error: Value = serde_json::from_slice(&output.stderr).unwrap();
    assert_eq!(error["error"]["code"], "invalid_diagram");
}
