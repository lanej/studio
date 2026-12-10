//! Inline syntax paint through the actual offline renderer, without changing authored text.
use serde_json::{Value, json};
use std::{fs, path::Path, process::Command};
fn render(root: &Path, language: &str) -> (String, Value, Value) {
    let analysis = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("examples/acceptance")
        .join(language);
    let data: Value =
        serde_json::from_slice(&fs::read(analysis.join("analysis.json")).unwrap()).unwrap();
    let request = json!({"version":1,"analysis_id":data["analysis_id"],"title":"Inline references", "nodes":[
 {"id":"first","title":"Use `Client`","summary":"Call `_reset` or `Client.send()`; `return \"ready\"`.","status":"changed"},
 {"id":"last","title":"Result","summary":"Keep `DONE` and `False` visible."}],
 "groups":[{"id":"group","title":"`Client` flow","node_ids":["first","last"]}],
 "edges":[{"from":"first","to":"last","role":"flow","label":"`Client.send()`","kind":"conceptual"}]});
    let request_path = root.join(format!("{language}.json"));
    fs::write(&request_path, request.to_string()).unwrap();
    let output = root.join(language);
    let result = Command::new(env!("CARGO_BIN_EXE_one-sheet"))
        .args([
            "render",
            analysis.to_str().unwrap(),
            "--request",
            request_path.to_str().unwrap(),
            "--output",
            output.to_str().unwrap(),
            "--width",
            "782",
        ])
        .env("PATH", "")
        .env("XDG_CACHE_HOME", root.join("missing-cache"))
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{language}: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    let saved: Value =
        serde_json::from_slice(&fs::read(output.join("diagram.json")).unwrap()).unwrap();
    (
        fs::read_to_string(output.join("diagram.svg")).unwrap(),
        saved,
        request,
    )
}
#[test]
fn all_supported_languages_color_inline_references_on_each_surface() {
    let temp = tempfile::tempdir().unwrap();
    for language in ["python", "go", "rust", "typescript", "tsx"] {
        let (svg, saved, request) = render(temp.path(), language);
        for (authored, rendered) in request["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .zip(saved["nodes"].as_array().unwrap())
        {
            assert_eq!(authored["title"], rendered["title"]);
            assert_eq!(authored["summary"], rendered["summary"]);
        }
        let doc = roxmltree::Document::parse(&svg).unwrap();
        let spans: Vec<_> = doc
            .descendants()
            .filter(|n| n.attribute("data-inline-code") == Some("true"))
            .collect();
        assert!(!spans.is_empty());
        assert!(
            spans
                .iter()
                .all(|n| n.parent().unwrap().attribute("data-syntax-language") == Some(language))
        );
        let contains_color = |node: roxmltree::Node<'_, '_>, color: &str| {
            node.descendants()
                .any(|p| p.has_tag_name("path") && p.attribute("fill") == Some(color))
        };
        let card = doc
            .descendants()
            .find(|n| n.attribute("data-node-id") == Some("first"))
            .unwrap();
        assert!(
            contains_color(card, "#d2a8ff"),
            "function reference lacks color: {language}"
        );
        assert!(
            contains_color(card, "#ffa657"),
            "type reference lacks color: {language}"
        );
        assert!(
            contains_color(card, "#ff7b72"),
            "keyword lacks color: {language}"
        );
        let group = doc
            .descendants()
            .find(|n| n.attribute("data-group-header") == Some("group"))
            .unwrap();
        assert!(contains_color(group, "#ffa657"));
        let edge = doc
            .descendants()
            .find(|n| n.attribute("data-edge-label") == Some("true"))
            .unwrap();
        assert!(contains_color(edge, "#d2a8ff"));
        let desc = doc
            .descendants()
            .find(|n| n.attribute("id") == Some("diagram-description"))
            .unwrap()
            .text()
            .unwrap();
        assert!(desc.contains("Client.send()"));
    }
}
#[test]
fn mixed_language_citations_and_excerpt_only_sources_infer_locally() {
    use one_sheet::{
        model::{Acquired, Provenance},
        render::{self, RenderDirection, RenderOptions},
        session,
    };
    use std::collections::BTreeMap;
    let files = BTreeMap::from([
        ("example.py".into(), "def run(): return True\n".into()),
        (
            "example.ts".into(),
            "function run() { return true; }\n".into(),
        ),
    ]);
    let a = session::create(Acquired {
        provenance: Provenance {
            url: "https://github.com/pr-flow-fixture/inline/pull/1".into(),
            repository: "pr-flow-fixture/inline".into(),
            title: "Mixed inline source".into(),
            number: 1,
            base_sha: "a".repeat(40),
            head_sha: "b".repeat(40),
            merge_base_sha: "a".repeat(40),
            include_tests: false,
            changed_paths: files.keys().cloned().collect(),
        },
        before: files.clone(),
        after: files,
        renames: BTreeMap::new(),
        diagnostics: vec![],
    })
    .unwrap();
    let id = |path: &str| {
        a.graph
            .nodes
            .iter()
            .find(|n| n.kind == "function" && n.after.as_ref().unwrap().source.path == path)
            .unwrap()
            .id
            .clone()
    };
    let py = id("example.py");
    let ts = id("example.ts");
    let story = json!({"version":1,"analysis_id":a.analysis_id,"title":"Mixed languages","nodes":[
 {"id":"py","title":"`True`","summary":"Call `Client.send()`.","excerpt":{"evidence_id":py,"revision":"after","start_line":1,"text":"def run(): return True"}},
 {"id":"ts","title":"`true`","summary":"Call `Client.send()`.","evidence_ids":[ts]},
 {"id":"both","title":"`DONE`","summary":"A generic `Client.send()` reference.","evidence_ids":[py,ts]}],
 "groups":[{"id":"python","title":"`True`","node_ids":["py"]},{"id":"mixed","title":"`DONE`","node_ids":["ts","both"]}],
 "edges":[{"from":"py","to":"ts","label":"`Client.send()`"},{"from":"py","to":"both","label":"`Client.send()`","evidence_ids":[py]}]});
    let temp = tempfile::tempdir().unwrap();
    render::render(
        &a,
        serde_json::from_value(story).unwrap(),
        temp.path(),
        RenderOptions {
            width: 782,
            direction: RenderDirection::Td,
        },
    )
    .unwrap();
    let svg = fs::read_to_string(temp.path().join("diagram.svg")).unwrap();
    let doc = roxmltree::Document::parse(&svg).unwrap();
    let languages = |node: roxmltree::Node<'_, '_>| {
        node.descendants()
            .filter_map(|n| n.attribute("data-syntax-language").map(str::to_owned))
            .collect::<std::collections::BTreeSet<_>>()
    };
    for (id, language) in [("py", "python"), ("ts", "typescript"), ("both", "generic")] {
        let node = doc
            .descendants()
            .find(|n| n.attribute("data-node-id") == Some(id))
            .unwrap();
        assert_eq!(
            languages(node),
            std::collections::BTreeSet::from([language.to_owned()])
        );
    }
    for (id, language) in [("python", "python"), ("mixed", "generic")] {
        let node = doc
            .descendants()
            .find(|n| n.attribute("data-group-header") == Some(id))
            .unwrap();
        assert_eq!(
            languages(node),
            std::collections::BTreeSet::from([language.to_owned()])
        );
    }
    let edges: Vec<_> = doc
        .descendants()
        .filter(|n| n.attribute("data-edge-label") == Some("true"))
        .collect();
    assert_eq!(
        languages(edges[0]),
        std::collections::BTreeSet::from(["generic".to_owned()])
    );
    assert_eq!(
        languages(edges[1]),
        std::collections::BTreeSet::from(["python".to_owned()])
    );
}
