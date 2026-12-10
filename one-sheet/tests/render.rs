//! Native rendering is exercised through the public CLI against a real saved capture.
use one_sheet::{
    model::{Acquired, Provenance},
    session,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

fn invoke(
    analysis: &Path,
    output: &Path,
    story: &Value,
    width: Option<usize>,
    direction: &str,
) -> std::process::Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_one-sheet"))
        .args([
            "render",
            analysis.to_str().unwrap(),
            "--request",
            "-",
            "--output",
            output.to_str().unwrap(),
            "--direction",
            direction,
        ])
        // Rendering must not need external tools, fonts, source reads, or network clients.
        .env("PATH", "")
        .env("XDG_CACHE_HOME", output.join("nonexistent-cache"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .args(
            width
                .into_iter()
                .flat_map(|w| ["--width".to_owned(), w.to_string()]),
        )
        .spawn()
        .unwrap();
    command
        .stdin
        .take()
        .unwrap()
        .write_all(story.to_string().as_bytes())
        .unwrap();
    command.wait_with_output().unwrap()
}

fn geometry(layout: &Value, width: usize) {
    assert_eq!(layout["width"], width);
    assert_eq!(layout["body_font_size"], 14);
    let graph_width = layout["graph_width"].as_f64().unwrap();
    let graph_height = layout["graph_height"].as_f64().unwrap();
    let offset = &layout["graph_offset"];
    let x_offset = offset["x"].as_f64().unwrap();
    let y_offset = offset["y"].as_f64().unwrap();
    assert!(x_offset >= 0.0 && y_offset >= 0.0);
    assert!(x_offset + graph_width <= width as f64);
    assert!(y_offset + graph_height <= layout["height"].as_f64().unwrap());
    for node in layout["nodes"].as_array().unwrap() {
        let x = node["x"].as_f64().unwrap();
        let y = node["y"].as_f64().unwrap();
        let w = node["width"].as_f64().unwrap();
        let h = node["height"].as_f64().unwrap();
        assert!(x.is_finite() && y.is_finite() && w.is_finite() && h.is_finite());
        assert!(x >= 0.0 && y >= 0.0 && w > 0.0 && h > 0.0);
        assert!(x + w <= graph_width + 0.1 && y + h <= graph_height + 0.1);
    }
    for edge in layout["edges"].as_array().unwrap() {
        let points = edge["points"].as_array().unwrap();
        assert!(points.len() >= 2);
        for point in points {
            let x = point["x"].as_f64().unwrap();
            let y = point["y"].as_f64().unwrap();
            assert!(x.is_finite() && y.is_finite());
            assert!(x >= 0.0 && y >= 0.0 && x <= graph_width && y <= graph_height);
        }
    }
}

fn render(analysis: &Path, output: &Path, story: &Value, width: usize) -> Value {
    let result = invoke(analysis, output, story, Some(width), "auto");
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert!(result.stderr.is_empty());
    let metadata: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(metadata["analysis_id"], story["analysis_id"]);
    let layout = serde_json::from_slice(&fs::read(output.join("layout.json")).unwrap()).unwrap();
    geometry(&layout, width);
    let svg = fs::read_to_string(output.join("diagram.svg")).unwrap();
    let document = roxmltree::Document::parse(&svg).unwrap();
    let root = document.root_element();
    assert_eq!(
        root.children()
            .find(|node| node.attribute("id") == Some("diagram-title"))
            .unwrap()
            .text(),
        Some(story["title"].as_str().unwrap())
    );
    assert!(
        !root
            .children()
            .any(|node| node.has_tag_name("path") || node.has_tag_name("text"))
    );
    assert_eq!(layout["graph_offset"]["y"], 16.);
    layout
}

fn failure(
    analysis: &Path,
    output: &Path,
    story: &Value,
    width: usize,
    direction: &str,
    code: &str,
) {
    let result = invoke(analysis, output, story, Some(width), direction);
    assert!(!result.status.success());
    assert!(result.stdout.is_empty());
    let error: Value = serde_json::from_slice(&result.stderr).unwrap();
    assert_eq!(error["error"]["code"], code, "{error}");
}

#[test]
fn authored_diagram_is_readable_reproducible_and_rejects_invalid_stories() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path();
    let analysis_dir = root.join("analysis");
    let source = BTreeMap::from([("lib.rs".into(), "pub fn entry() {}\n".into())]);
    let analysis = session::create(Acquired {
        provenance: Provenance {
            url: "https://github.com/pr-flow-fixture/render/pull/1".into(),
            title: "Native renderer fixture".into(),
            repository: "pr-flow-fixture/render".into(),
            number: 1,
            base_sha: "a".repeat(40),
            head_sha: "b".repeat(40),
            merge_base_sha: "a".repeat(40),
            include_tests: false,
            changed_paths: vec![],
        },
        before: source.clone(),
        after: source,
        renames: BTreeMap::new(),
        diagnostics: vec![],
    })
    .unwrap();
    session::save(&analysis, &analysis_dir).unwrap();
    let mut grouped: Value =
        serde_json::from_str(include_str!("fixtures/render/grouped.json")).unwrap();
    grouped["analysis_id"] = json!(analysis.analysis_id);
    let narrow = root.join("grouped-526");
    let layout = render(&analysis_dir, &narrow, &grouped, 526);
    assert_eq!(layout["direction"], "td");
    assert_eq!(layout["width"], 526);
    assert_eq!(layout["body_font_size"], 14);
    let svg = fs::read_to_string(narrow.join("diagram.svg")).unwrap();
    let document = roxmltree::Document::parse(&svg).unwrap();
    let svg_root = document.root_element();
    assert_eq!(svg_root.tag_name().name(), "svg");
    assert_eq!(
        svg_root.attribute("width").unwrap().parse::<f64>().unwrap(),
        526.0
    );
    let description = document
        .descendants()
        .filter(|n| n.has_tag_name("desc"))
        .filter_map(|n| n.text())
        .collect::<Vec<_>>()
        .join(" ");
    assert!(description.contains("Résumé: select only the relationships that help."));
    assert!(document.descendants().any(|n| n.has_tag_name("path")));
    assert!(!document.descendants().any(|n| n.has_tag_name("text")));
    let duplicate = root.join("repeat");
    render(&analysis_dir, &duplicate, &grouped, 526);
    assert_eq!(
        fs::read(narrow.join("diagram.svg")).unwrap(),
        fs::read(duplicate.join("diagram.svg")).unwrap()
    );
    assert_eq!(
        fs::read(narrow.join("layout.json")).unwrap(),
        fs::read(duplicate.join("layout.json")).unwrap()
    );
    failure(
        &analysis_dir,
        &narrow,
        &grouped,
        526,
        "auto",
        "output_exists",
    );

    let simple = json!({"version":1,"analysis_id":analysis.analysis_id,"title":"Change path","nodes":[
        {"id":"input","title":"Input","summary":"Accept a value."},
        {"id":"result","title":"Result","summary":"Return the value."}
    ],"edges":[{"from":"input","to":"result","label":"passes value"}]});
    let small = render(&analysis_dir, &root.join("simple-294"), &simple, 294);
    assert_eq!(small["direction"], "td");
    let wide = render(&analysis_dir, &root.join("simple-526"), &simple, 526);
    assert_eq!(wide["direction"], "lr");
    let tablet = render(&analysis_dir, &root.join("simple-350"), &simple, 350);
    assert_eq!(tablet["direction"], "td");
    let desktop = render(&analysis_dir, &root.join("grouped-782"), &grouped, 782);
    assert_eq!(desktop["width"], 782);
    let default_dir = root.join("default-column");
    let default = invoke(&analysis_dir, &default_dir, &grouped, None, "auto");
    assert!(
        default.status.success(),
        "{}",
        String::from_utf8_lossy(&default.stderr)
    );
    let metadata: Value = serde_json::from_slice(&default.stdout).unwrap();
    assert_eq!(metadata["width"], 782);
    let layout: Value =
        serde_json::from_slice(&fs::read(default_dir.join("layout.json")).unwrap()).unwrap();
    geometry(&layout, 782);
    assert_eq!(
        fs::read(default_dir.join("diagram.svg")).unwrap(),
        fs::read(root.join("grouped-782/diagram.svg")).unwrap()
    );
    let style = Command::new(env!("CARGO_BIN_EXE_one-sheet"))
        .arg("style")
        .output()
        .unwrap();
    assert!(style.status.success());
    let style: Value = serde_json::from_slice(&style.stdout).unwrap();
    assert_eq!(style["defaults"]["width"], metadata["width"]);

    // Authored explanation of sindresorhus/ky#779: seven cards, a retry loop,
    // shortcut branches and an external entry into shared retry machinery.
    // Keep its text and topology intact while fitting a normal PR column.
    let mut ky: Value =
        serde_json::from_str(include_str!("fixtures/render/ky-retry.json")).unwrap();
    ky["analysis_id"] = json!(analysis.analysis_id);
    let ky_grouped = render(&analysis_dir, &root.join("ky-grouped-782"), &ky, 782);
    // Larger relationship labels can grow vertically; retain a bounded layout budget.
    assert!(ky_grouped["height"].as_f64().unwrap() <= 1400.0);
    assert_eq!(ky_grouped["nodes"].as_array().unwrap().len(), 7);
    assert_eq!(ky_grouped["edges"].as_array().unwrap().len(), 9);
    for (actual, authored) in ky_grouped["edges"]
        .as_array()
        .unwrap()
        .iter()
        .zip(ky["edges"].as_array().unwrap())
    {
        assert_eq!(actual["from"], authored["from"]);
        assert_eq!(actual["to"], authored["to"]);
        assert_eq!(actual["kind"], authored["kind"]);
        assert_eq!(actual["label"], authored["label"]);
    }
    let ky_grouped_medium = render(&analysis_dir, &root.join("ky-grouped-526"), &ky, 526);
    assert!(ky_grouped_medium["height"].as_f64().unwrap() <= 2400.0);
    ky["groups"] = json!([]);
    let ky_medium = render(&analysis_dir, &root.join("ky-526"), &ky, 526);
    assert!(ky_medium["height"].as_f64().unwrap() <= 2000.0);
    let ky_wide = render(&analysis_dir, &root.join("ky-782"), &ky, 782);
    assert!(ky_wide["height"].as_f64().unwrap() <= 1250.0);
    assert_eq!(ky_wide["direction"], "td");

    let mut invalid = simple.clone();
    invalid["edges"][0]["to"] = json!("missing");
    failure(
        &analysis_dir,
        &root.join("dangling"),
        &invalid,
        294,
        "auto",
        "invalid_diagram",
    );
    invalid = simple.clone();
    invalid["analysis_id"] = json!("another-analysis");
    failure(
        &analysis_dir,
        &root.join("mismatch"),
        &invalid,
        294,
        "auto",
        "analysis_mismatch",
    );
    invalid = simple.clone();
    invalid["nodes"][0]["evidence_ids"] = json!(["missing-evidence"]);
    failure(
        &analysis_dir,
        &root.join("evidence"),
        &invalid,
        294,
        "auto",
        "unknown_ids",
    );
    failure(
        &analysis_dir,
        &root.join("too-wide"),
        &simple,
        294,
        "lr",
        "diagram_too_wide",
    );
    invalid = simple.clone();
    invalid["nodes"][0]["title"] = json!("Missing \u{10ffff}");
    failure(
        &analysis_dir,
        &root.join("glyph"),
        &invalid,
        294,
        "auto",
        "unsupported_glyph",
    );
    invalid["nodes"][0]["title"] = json!("Mixed \u{202e}direction");
    failure(
        &analysis_dir,
        &root.join("bidi"),
        &invalid,
        294,
        "auto",
        "unsupported_text_direction",
    );

    // This cyclic story previously hid a relationship behind an unrelated card.
    let mut crossing: Value =
        serde_json::from_str(include_str!("fixtures/render/crossing.json")).unwrap();
    crossing["analysis_id"] = json!(analysis.analysis_id);
    let crossing_dir = root.join("crossing");
    let result = invoke(&analysis_dir, &crossing_dir, &crossing, Some(782), "auto");
    if result.status.success() {
        let layout: Value =
            serde_json::from_slice(&fs::read(crossing_dir.join("layout.json")).unwrap()).unwrap();
        geometry(&layout, 782);
        // Sample the routed segments against independent visible-card bounds.
        for edge in layout["edges"].as_array().unwrap() {
            for pair in edge["points"].as_array().unwrap().windows(2) {
                for step in 1..100 {
                    let t = f64::from(step) / 100.0;
                    let x = pair[0]["x"].as_f64().unwrap() * (1.0 - t)
                        + pair[1]["x"].as_f64().unwrap() * t;
                    let y = pair[0]["y"].as_f64().unwrap() * (1.0 - t)
                        + pair[1]["y"].as_f64().unwrap() * t;
                    for node in layout["nodes"].as_array().unwrap() {
                        if node["id"] == edge["from"] || node["id"] == edge["to"] {
                            continue;
                        }
                        let left = node["x"].as_f64().unwrap();
                        let top = node["y"].as_f64().unwrap();
                        assert!(
                            !(x > left + 0.5
                                && x < left + node["width"].as_f64().unwrap() - 0.5
                                && y > top + 0.5
                                && y < top + node["height"].as_f64().unwrap() - 0.5),
                            "relationship hidden behind card"
                        );
                    }
                }
            }
        }
    } else {
        let error: Value = serde_json::from_slice(&result.stderr).unwrap();
        assert_eq!(error["error"]["code"], "diagram_too_wide");
        assert!(!crossing_dir.exists());
    }
}
