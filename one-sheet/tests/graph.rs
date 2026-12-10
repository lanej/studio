use one_sheet::{compare::compare, model::*};
use std::collections::BTreeMap;

fn source(line: usize) -> Source {
    Source {
        path: "lib.rs".into(),
        line,
        end_line: line,
    }
}
fn graph(version: &str) -> Graph {
    let mut g = Graph::default();
    let root = g.node(
        "module",
        "lib.rs",
        "rust:lib.rs",
        source(1),
        version.into(),
        None,
    );
    let run = g.node(
        "function",
        "run",
        "rust:lib.rs::run",
        source(2),
        version.into(),
        Some(root.clone()),
    );
    let helper = g.node(
        "function",
        "helper",
        "rust:lib.rs::helper",
        source(10),
        "helper".into(),
        Some(root),
    );
    let call = g.node(
        "call",
        "run()",
        "rust:lib.rs::run",
        source(3),
        version.into(),
        Some(run.clone()),
    );
    g.edges.push(Edge {
        source: call,
        target: run.clone(),
        kind: "call".into(),
        label: "calls".into(),
        evidence: source(3),
    });
    let helper_call = g.node(
        "call",
        "helper()",
        "rust:lib.rs::run",
        source(4),
        "helper()".into(),
        Some(run),
    );
    g.edges.push(Edge {
        source: helper_call,
        target: helper,
        kind: "call".into(),
        label: "calls".into(),
        evidence: source(4),
    });
    g
}
fn document() -> Document {
    Document {
        schema_version: 2,
        provenance: Provenance {
            url: "https://github.com/lanej/pr-flow/pull/1".into(),
            title: "a change".into(),
            repository: "lanej/pr-flow".into(),
            number: 1,
            base_sha: "a".repeat(40),
            head_sha: "b".repeat(40),
            merge_base_sha: "c".repeat(40),
            include_tests: false,
            changed_paths: vec!["lib.rs".into()],
        },
        graph: compare(&graph("old"), &graph("new"), &BTreeMap::new()),
    }
}
#[test]
fn static_map_preserves_retained_context_and_unknown_revision_evidence() {
    let doc = document();
    let g = &doc.graph;
    let run = g.nodes.iter().find(|n| n.label == "run").unwrap();
    assert!(g.edges.iter().any(|e| e.source == run.id
        && e.target == run.id
        && e.status == Status::Changed
        && !e.contributors.is_empty()));
    assert!(g.detail.nodes.iter().any(|n| n.kind == "call"));
    assert!(g.detail.edges.iter().any(|e| e.kind == "contains"));
    assert!(g.nodes.iter().any(|n| n.label == "helper"));
    let unchanged = compare(&graph("new"), &graph("new"), &BTreeMap::new());
    assert_eq!(unchanged.nodes.len(), 3);
    assert!(unchanged.nodes.iter().all(|n| n.status == Status::Retained));

    // Missing syntax evidence must not become a removal, including across a
    // rename. A genuine deletion still has affirmative removal evidence.
    let before = graph("old");
    let mut omitted = Graph::default();
    omitted.omitted_paths.insert("renamed.rs".into());
    omitted.warn("renamed.rs", 1, "Syntax unavailable");
    let renames = BTreeMap::from([("lib.rs".into(), "renamed.rs".into())]);
    let unknown = compare(&before, &omitted, &renames);
    assert!(unknown.nodes.is_empty() && unknown.detail.nodes.is_empty());
    assert_eq!(unknown.coverage.total_nodes, 0);
    assert_eq!(unknown.diagnostics[0].revision.as_deref(), Some("after"));
    let reverse = compare(&omitted, &before, &renames);
    assert!(reverse.nodes.is_empty() && reverse.detail.nodes.is_empty());
    assert_eq!(reverse.diagnostics[0].revision.as_deref(), Some("before"));
    let deleted = compare(&before, &Graph::default(), &BTreeMap::new());
    assert!(!deleted.nodes.is_empty());
    assert!(deleted.nodes.iter().all(|n| n.status == Status::Removed));
}
#[test]
fn correspondence_keeps_renames_and_declines_ambiguous_duplicate_calls() {
    let mut before = graph("old");
    let mut after = graph("new");
    for n in &mut after.nodes {
        n.source.path = "renamed.rs".into();
        n.owner = n.owner.replace("lib.rs", "renamed.rs");
    }
    for e in &mut after.edges {
        e.evidence.path = "renamed.rs".into();
    }
    let renamed = compare(
        &before,
        &after,
        &BTreeMap::from([("lib.rs".into(), "renamed.rs".into())]),
    );
    assert!(
        renamed
            .nodes
            .iter()
            .filter(|n| n.kind == "function")
            .all(|n| n.before.is_some() && n.after.is_some())
    );
    let owner = before
        .nodes
        .iter()
        .find(|n| n.label == "run")
        .unwrap()
        .id
        .clone();
    before.node(
        "call",
        "same()",
        "rust:lib.rs::run",
        source(5),
        "same()".into(),
        Some(owner),
    );
    let owner = after
        .nodes
        .iter()
        .find(|n| n.label == "run")
        .unwrap()
        .id
        .clone();
    after.node(
        "call",
        "same()",
        "rust:lib.rs::run",
        source(5),
        "same()".into(),
        Some(owner.clone()),
    );
    after.node(
        "call",
        "same()",
        "rust:lib.rs::run",
        source(6),
        "same()".into(),
        Some(owner),
    );
    let compared = compare(
        &before,
        &after,
        &BTreeMap::from([("lib.rs".into(), "renamed.rs".into())]),
    );
    assert_eq!(
        compared
            .detail
            .nodes
            .iter()
            .filter(|n| n.label == "same()" && n.before.is_some() && n.after.is_some())
            .count(),
        0
    );
}
