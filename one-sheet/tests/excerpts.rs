//! Excerpts are caller-supplied text with offline-validated source citations.
use serde_json::{Value, json};
use std::{
    fs,
    path::Path,
    process::{Command, Output, Stdio},
    time::Duration,
};
use wait_timeout::ChildExt;
fn render(root: &Path, name: &str, story: &Value) -> Output {
    let request = root.join(format!("{name}.json"));
    fs::write(&request, serde_json::to_vec(story).unwrap()).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_one-sheet"))
        .args([
            "render",
            concat!(env!("CARGO_MANIFEST_DIR"), "/examples/ky-retry/analysis"),
            "--request",
            request.to_str().unwrap(),
            "--output",
            root.join(name).to_str().unwrap(),
            "--width",
            "294",
        ])
        .env("PATH", "")
        .env("XDG_CACHE_HOME", root.join("no-source-cache"))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    if child
        .wait_timeout(Duration::from_secs(10))
        .unwrap()
        .is_none()
    {
        child.kill().unwrap();
        child.wait().unwrap();
        panic!("render exceeded 10 seconds for {name}");
    }
    child.wait_with_output().unwrap()
}
#[test]
fn cited_excerpt_preserves_raw_code_wraps_and_rejects_invalid_source_ranges() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path();
    // The source reference is real; the supplied template literal exercises the documented trust boundary.
    let code = "\t\tif (allowed) {\r\n\r\n\t\t\treturn `a_very_long_template_literal_for_the_result_${request.identifier}`;\r\n\t\t}\r\n";
    let story = json!({"version":1,"analysis_id":"3bb782bea0c46f9a72d53bce6b1ab9232a0e2199ec0b258818f40aa2091e4d08","title":"Agent-supplied excerpt example","nodes":[{"id":"guard","title":"Choose a delay","summary":"Retain the explanation around the code.","excerpt":{"evidence_id":"d5eccb208611f8aeb","revision":"after","start_line":314,"text":code}}],"edges":[]});
    let output = render(root, "snippet", &story);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let saved: Value =
        serde_json::from_slice(&fs::read(root.join("snippet/diagram.json")).unwrap()).unwrap();
    assert_eq!(saved["nodes"][0]["excerpt"]["text"], code);
    let layout: Value =
        serde_json::from_slice(&fs::read(root.join("snippet/layout.json")).unwrap()).unwrap();
    let excerpt = &layout["nodes"][0]["excerpt"];
    assert_eq!(excerpt["source"]["path"], "source/core/Ky.ts");
    assert_eq!(excerpt["source"]["end_line"], 317);
    assert_eq!(excerpt["source"]["text_verified"], false);
    assert!(
        excerpt["source"]["source_url"]
            .as_str()
            .unwrap()
            .contains("f5ad950742ffe468fa12f959c64246a30afaeb85/source/core/Ky.ts#L314-L317")
    );
    let lines = excerpt["lines"].as_array().unwrap();
    assert!(lines.len() > 3);
    assert!(lines.iter().any(|l| l["continuation"] == true));
    assert_eq!(excerpt["language"], "typescript");
    assert!(lines.iter().any(
        |line| line["highlights"].as_array().unwrap().iter().any(|span| {
            let text = line["text"].as_str().unwrap();
            let token = &text
                [span["start"].as_u64().unwrap() as usize..span["end"].as_u64().unwrap() as usize];
            token == "return" && span["color"] == "#ff7b72"
        })
    ));
    let bounds = &excerpt["bounds"];
    for line in lines {
        assert!(
            line["x"].as_f64().unwrap() + line["width"].as_f64().unwrap()
                <= bounds["x"].as_f64().unwrap() + bounds["width"].as_f64().unwrap() + 0.001
        );
        assert!(
            line["y"].as_f64().unwrap() + line["height"].as_f64().unwrap()
                <= bounds["y"].as_f64().unwrap() + bounds["height"].as_f64().unwrap() + 0.001
        );
    }
    let middle = lines
        .iter()
        .filter(|l| l["source_line"] == 316)
        .map(|l| l["text"].as_str().unwrap())
        .collect::<String>();
    assert_eq!(
        middle,
        "    return `a_very_long_template_literal_for_the_result_${request.identifier}`;"
    );
    let svg = fs::read_to_string(root.join("snippet/diagram.svg")).unwrap();
    let doc = roxmltree::Document::parse(&svg).unwrap();
    assert_eq!(
        doc.descendants()
            .filter(|n| n.attribute("data-excerpt").is_some())
            .count(),
        1
    );
    assert!(
        !doc.descendants()
            .any(|n| n.attribute("data-inline-code").is_some())
    );
    assert!(svg.contains("data-code-continuation"));
    let description = doc
        .descendants()
        .find(|n| n.attribute("id") == Some("diagram-description"))
        .unwrap()
        .text()
        .unwrap();
    assert!(description.contains("${request.identifier}`"));
    let markdown = fs::read_to_string(root.join("snippet/diagram.md")).unwrap();
    assert!(markdown.contains("#L314-L317"));
    assert!(markdown.contains("agent-supplied"));
    assert!(!markdown.contains('\r'));
    assert!(
        markdown
            .lines()
            .any(|line| line.starts_with("![") && line.ends_with("](diagram.svg)"))
    );
    assert!(
        lines
            .iter()
            .any(|line| line["source_line"] == 315 && line["text"] == "")
    );
    let mut invalid = story.clone();
    invalid["nodes"][0]["excerpt"]["start_line"] = json!(375);
    let output = render(root, "outside", &invalid);
    assert!(!output.status.success());
    assert!(!root.join("outside").exists());
    let error: Value = serde_json::from_slice(&output.stderr).unwrap();
    assert_eq!(error["error"]["code"], "invalid_diagram");
    invalid["nodes"][0]["excerpt"] = json!({"evidence_id":"d41b862caffbf472d","revision":"before","start_line":8,"text":"throw error;"});
    let output = render(root, "missing-revision", &invalid);
    assert!(!output.status.success());
    assert!(!root.join("missing-revision").exists());
    invalid["nodes"][0]["excerpt"]["evidence_id"] = json!("unknown");
    assert!(!render(root, "unknown", &invalid).status.success());
}

#[test]
fn maximum_indentation_renders_within_the_cli_budget() {
    let temporary = tempfile::tempdir().unwrap();
    let code = format!("{}x", "\t".repeat(3999));
    let story = json!({"version":1,"analysis_id":"3bb782bea0c46f9a72d53bce6b1ab9232a0e2199ec0b258818f40aa2091e4d08","title":"Indented excerpt","nodes":[{"id":"guard","title":"Guard","excerpt":{"evidence_id":"d5eccb208611f8aeb","revision":"after","start_line":314,"text":code}}],"edges":[]});
    let output = render(temporary.path(), "indented", &story);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let layout: Value =
        serde_json::from_slice(&fs::read(temporary.path().join("indented/layout.json")).unwrap())
            .unwrap();
    let lines = layout["nodes"][0]["excerpt"]["lines"].as_array().unwrap();
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0]["text"], "x");
    let saved: Value =
        serde_json::from_slice(&fs::read(temporary.path().join("indented/diagram.json")).unwrap())
            .unwrap();
    assert_eq!(saved["nodes"][0]["excerpt"]["text"], code);
}

#[test]
fn tabs_after_combining_marks_keep_their_rendered_columns() {
    let temporary = tempfile::tempdir().unwrap();
    let code = "\t\u{301}\tX\nx";
    let story = json!({"version":1,"analysis_id":"3bb782bea0c46f9a72d53bce6b1ab9232a0e2199ec0b258818f40aa2091e4d08","title":"Unicode tab stops","nodes":[{"id":"guard","title":"Guard","excerpt":{"evidence_id":"d5eccb208611f8aeb","revision":"after","start_line":314,"text":code}}],"edges":[]});
    let output = render(temporary.path(), "unicode", &story);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let layout: Value =
        serde_json::from_slice(&fs::read(temporary.path().join("unicode/layout.json")).unwrap())
            .unwrap();
    let lines = layout["nodes"][0]["excerpt"]["lines"].as_array().unwrap();
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0]["text"], "    \u{301}    X");
    assert_eq!(lines[1]["text"], "x");
}

#[test]
fn multiline_comments_keep_their_color_across_soft_wraps() {
    let temporary = tempfile::tempdir().unwrap();
    let code = "/* a very long comment that will wrap across several display lines without losing its color\nreturn must still be a comment here */\nreturn \"ready\";";
    let story = json!({"version":1,"analysis_id":"3bb782bea0c46f9a72d53bce6b1ab9232a0e2199ec0b258818f40aa2091e4d08","title":"Comment context","nodes":[{"id":"guard","title":"Guard","excerpt":{"evidence_id":"d5eccb208611f8aeb","revision":"after","start_line":314,"text":code}}],"edges":[]});
    let output = render(temporary.path(), "comment", &story);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let layout: Value =
        serde_json::from_slice(&fs::read(temporary.path().join("comment/layout.json")).unwrap())
            .unwrap();
    let lines = layout["nodes"][0]["excerpt"]["lines"].as_array().unwrap();
    assert!(
        lines
            .iter()
            .any(|line| line["source_line"] == 314 && line["continuation"] == true)
    );
    for line in lines
        .iter()
        .filter(|line| line["source_line"].as_u64().unwrap() < 316)
    {
        let spans = line["highlights"].as_array().unwrap();
        assert!(!spans.is_empty());
        assert!(
            spans
                .iter()
                .all(|span| span["kind"] == "comment" && span["color"] == "#8b949e")
        );
    }
    let last = lines.last().unwrap();
    assert!(
        last["highlights"]
            .as_array()
            .unwrap()
            .iter()
            .any(|span| span["kind"] == "string" && span["color"] == "#a5d6ff")
    );
}

#[test]
fn source_badges_show_file_ranges_with_matching_markdown_links() {
    let temporary = tempfile::tempdir().unwrap();
    let story = json!({"version":1,"analysis_id":"3bb782bea0c46f9a72d53bce6b1ab9232a0e2199ec0b258818f40aa2091e4d08","title":"Source links","nodes":[
        {"id":"z","title":"Signal retry","evidence_ids":["dc2167db13e1b34db"],"excerpt":{"evidence_id":"dc2167db13e1b34db","revision":"after","start_line":72,"text":"throw new ForceRetryError(options);"}},
        {"id":"a","title":"Check limit","evidence_ids":["d5eccb208611f8aeb"],"excerpt":{"evidence_id":"d5eccb208611f8aeb","revision":"before","start_line":306,"text":"if (retryCount > limit) {\n    throw error;\n}"}}
    ],"edges":[{"from":"z","to":"a","kind":"conceptual","label":"check limit"}]});
    let output = render(temporary.path(), "badges", &story);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let output = temporary.path().join("badges");
    let svg = fs::read_to_string(output.join("diagram.svg")).unwrap();
    let doc = roxmltree::Document::parse(&svg).unwrap();
    let layout: Value =
        serde_json::from_slice(&fs::read(output.join("layout.json")).unwrap()).unwrap();
    let markdown = fs::read_to_string(output.join("diagram.md")).unwrap();
    for (id, key, label, sha, range) in [
        (
            "z",
            "S1",
            "Ky.ts:72",
            "f5ad950742ffe468fa12f959c64246a30afaeb85",
            "L72-L72",
        ),
        (
            "a",
            "S2",
            "Ky.ts:306–308",
            "836feb45599e937f50f0d1e51ce4b791188a8c3c",
            "L306-L308",
        ),
    ] {
        let node = layout["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|n| n["id"] == id)
            .unwrap();
        let excerpt = &node["excerpt"];
        assert_eq!(excerpt["source"]["key"], key);
        assert_eq!(excerpt["source"]["label"], label);
        let url =
            format!("https://github.com/sindresorhus/ky/blob/{sha}/source/core/Ky.ts#{range}");
        assert_eq!(excerpt["source"]["source_url"], url);
        let link = doc
            .descendants()
            .find(|n| n.attribute("data-source-key") == Some(key))
            .unwrap();
        assert!(link.has_tag_name("a"));
        assert_eq!(link.attribute("href"), Some(url.as_str()));
        assert_eq!(link.attribute("tabindex"), Some("0"));
        assert!(
            link.attribute("aria-label")
                .unwrap()
                .contains("source/core/Ky.ts")
        );
        assert!(
            link.descendants()
                .any(|n| n.has_tag_name("svg") && n.attribute("viewBox") == Some("0 0 16 16"))
        );
        let bounds = &excerpt["badge_bounds"];
        assert!(bounds["x"].as_f64().unwrap() >= node["x"].as_f64().unwrap());
        assert!(
            bounds["x"].as_f64().unwrap() + bounds["width"].as_f64().unwrap()
                <= node["x"].as_f64().unwrap() + node["width"].as_f64().unwrap()
        );
        assert!(
            bounds["y"].as_f64().unwrap() + bounds["height"].as_f64().unwrap()
                <= excerpt["bounds"]["y"].as_f64().unwrap()
        );
        let markdown_link = format!("[{label}]({url})");
        assert!(markdown.find(&markdown_link).unwrap() < markdown.find("<details>").unwrap());
    }
    assert!(
        doc.descendants()
            .any(|n| n.attribute("id") == Some("icon-license"))
    );
    assert!(markdown.contains("<summary>Supporting source references</summary>"));
    let mut revisions = story.clone();
    revisions["nodes"][0]["excerpt"] = json!({"evidence_id":"d5eccb208611f8aeb","revision":"after","start_line":306,"text":"if (retryCount > limit) {\n    throw error;\n}"});
    let output = render(temporary.path(), "revisions", &revisions);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let markdown = fs::read_to_string(temporary.path().join("revisions/diagram.md")).unwrap();
    assert!(markdown.contains("[Ky.ts:306–308 (after)]("));
    assert!(markdown.contains("[Ky.ts:306–308 (before)]("));
}
