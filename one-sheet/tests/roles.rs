//! Semantic roles use fixed vector assets through the real offline renderer.
use serde_json::{Value, json};
use std::{
    fs,
    path::Path,
    process::{Command, Output},
};

fn render(root: &Path, name: &str, story: &Value, width: &str) -> Output {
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
            "--width",
            width,
        ])
        .env("PATH", "")
        .env("XDG_CACHE_HOME", root.join("no-cache"))
        .output()
        .unwrap()
}

#[test]
fn roles_are_visible_accessible_and_optional() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path();
    let story = json!({
        "version":1,
        "analysis_id":"3bb782bea0c46f9a72d53bce6b1ab9232a0e2199ec0b258818f40aa2091e4d08",
        "title":"Policy lookup example",
        "nodes":[
            {"id":"service","role":"external-service","title":"Request policy","summary":"Read the policy service.","status":"changed"},
            {"id":"normalize","role":"logic","title":"Normalize values","summary":"Prepare the lookup key.","status":"added"},
            {"id":"decision","role":"decision","title":"Policy cached?","summary":"Choose a source for this lookup.","status":"context"},
            {"id":"database","role":"database","title":"Read cached policy","summary":"Query persistent storage."},
            {"id":"delay","role":"delay","title":"Wait before retry","summary":"Apply the requested delay."}
        ],
        "edges":[
            {"from":"service","to":"normalize","label":"response"},
            {"from":"normalize","to":"decision","label":"lookup key"},
            {"from":"decision","to":"database","label":"cached"},
            {"from":"decision","to":"delay","label":"retry needed"}
        ]
    });
    let output = render(root, "roles", &story, "782");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let svg = fs::read_to_string(root.join("roles/diagram.svg")).unwrap();
    let document = roxmltree::Document::parse(&svg).unwrap();
    let icons: Vec<_> = document
        .descendants()
        .filter(|n| n.attribute("data-role-icon").is_some())
        .collect();
    assert_eq!(icons.len(), 5);
    assert!(
        icons
            .iter()
            .all(|n| n.attribute("aria-hidden") == Some("true")
                && n.descendants().any(|p| p.has_tag_name("path")))
    );
    let description = document
        .descendants()
        .find(|n| n.attribute("id") == Some("diagram-description"))
        .unwrap()
        .text()
        .unwrap();
    assert!(description.contains("Policy cached? (Decision)"));
    assert!(description.contains("Request policy (External service)"));
    assert!(svg.contains("MIT License") && svg.contains("GitHub Inc."));
    let layout: Value =
        serde_json::from_slice(&fs::read(root.join("roles/layout.json")).unwrap()).unwrap();
    for node in layout["nodes"].as_array().unwrap() {
        let icon = &node["icon_bounds"];
        assert_eq!(icon["width"], 16.);
        assert_eq!(icon["height"], 16.);
        assert!(icon["x"].as_f64().unwrap() >= node["x"].as_f64().unwrap());
        assert!(icon["y"].as_f64().unwrap() >= node["y"].as_f64().unwrap());
        assert!(
            icon["x"].as_f64().unwrap() + 16.
                <= node["x"].as_f64().unwrap() + node["width"].as_f64().unwrap()
        );
        assert!(
            icon["y"].as_f64().unwrap() + 16.
                <= node["y"].as_f64().unwrap() + node["height"].as_f64().unwrap()
        );
    }
    let saved: Value =
        serde_json::from_slice(&fs::read(root.join("roles/diagram.json")).unwrap()).unwrap();
    for (saved, authored) in saved["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .zip(story["nodes"].as_array().unwrap())
    {
        assert_eq!(saved["role"], authored["role"]);
        assert_eq!(saved["id"], authored["id"]);
    }
    let markdown = fs::read_to_string(root.join("roles/diagram.md")).unwrap();
    assert!(markdown.contains("Policy cached? (Decision)"));
    let mut narrow_story = story.clone();
    narrow_story["nodes"].as_array_mut().unwrap().truncate(3);
    narrow_story["edges"].as_array_mut().unwrap().truncate(2);
    let narrow = render(root, "narrow", &narrow_story, "294");
    assert!(
        narrow.status.success(),
        "{}",
        String::from_utf8_lossy(&narrow.stderr)
    );

    let mut invalid = story.clone();
    invalid["nodes"][0]["role"] = json!("arbitrary-icon-url");
    let failed = render(root, "invalid", &invalid, "782");
    assert!(!failed.status.success());
    assert!(!root.join("invalid").exists());
    let error: Value = serde_json::from_slice(&failed.stderr).unwrap();
    assert_eq!(error["error"]["code"], "invalid_request");

    let legacy: Value =
        serde_json::from_str(include_str!("../examples/ky-retry/story.json")).unwrap();
    let output = render(root, "legacy", &legacy, "782");
    assert!(output.status.success());
    for name in ["diagram.svg", "diagram.json", "layout.json", "diagram.md"] {
        assert_eq!(
            fs::read(root.join("legacy").join(name)).unwrap(),
            fs::read(
                Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("examples/ky-retry/detail-782")
                    .join(name)
            )
            .unwrap(),
            "unmarked {name} changed"
        );
    }
}
