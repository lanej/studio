use one_sheet::{compare::compare, extract::extract};
use std::collections::BTreeMap;

#[test]
fn typescript_and_tsx_preserve_declarations_references_and_uncertainty() {
    let files = BTreeMap::from([
        ("src/helpers.ts".into(), "export interface Props { title: string }\nexport type Title = string;\nexport function format(value: string): string { return value; }\nexport const mutable = () => format('old');\nlet callback = () => format('old');\nexport { callback };\nexport default function Card() { return format('card'); }\nexport class Service { send() { return format('sent'); } }\n".into()),
        ("src/App.tsx".into(), "import Card, { format as label, type Props, callback } from './helpers.js';\nimport * as Helpers from './helpers';\nconst _Badge = () => <span>underscore</span>;\nconst $Badge = () => <span>dollar</span>;\nconst Badge = () => <span>{label('badge')}</span>;\nexport const App = (props: Props) => <div><Card/><Badge/><_Badge/><$Badge/><Helpers.Card/>{label(props.title)}{callback()}</div>;\nfunction shadow(label: () => string) { label(); }\nfunction nested() { { const label = () => 'local'; label(); } label('outer'); try {} catch (label) { label(); } }\nfunction loop(items: (() => void)[]) { for (const label of items) label(); }\nfunction destructure({ label }: { label: () => void }) { label(); }\nfunction hoisted() { label(); if (true) { var label = () => 'local'; } }\nfunction choose(n: number) { switch(n) { case 1: const label = () => 'case'; label(); } }\nfunction enums() { enum label { Item } label(); }\nfunction namespaces() { namespace label { export const Item = 1; } label(); }\nfunction aliases() { import label = Helpers.Card; label(); }\n".into()),
        ("src/mutation.ts".into(), "export function unstable() {}\nunstable = () => {};\nunstable();\nexport function iterated() {}\nfor (iterated of []) {}\niterated();\nexport let changing = () => {};\nchanging();\n".into()),
        ("src/ambient.d.ts".into(), "declare function ghost(): void;\ndeclare class Ghost { render(): void; }\n".into()),
        ("src/broken.tsx".into(), "export const Broken = () => <div>".into()),
    ]);
    let graph = extract(&files);
    assert!(graph.omitted_paths.contains("src/broken.tsx"));
    assert!(
        !graph
            .nodes
            .iter()
            .any(|node| node.source.path == "src/broken.tsx")
    );
    assert!(
        graph
            .nodes
            .iter()
            .any(|node| node.kind == "interface" && node.label == "Props")
    );
    assert!(
        graph
            .nodes
            .iter()
            .any(|node| node.kind == "type" && node.label == "Title")
    );
    assert!(
        graph
            .nodes
            .iter()
            .any(|node| node.kind == "class" && node.label == "Service")
    );
    assert!(
        graph
            .nodes
            .iter()
            .any(|node| node.kind == "function" && node.label == "send")
    );
    let referenced = |kind: &str, label: &str| {
        graph
            .nodes
            .iter()
            .filter(|node| {
                node.kind == kind
                    && node.label == label
                    && node.resolution.as_deref() == Some("static-reference")
            })
            .count()
    };
    assert_eq!(referenced("jsx-reference", "Card"), 1);
    assert_eq!(referenced("jsx-reference", "Badge"), 1);
    assert_eq!(referenced("jsx-reference", "_Badge"), 1);
    assert_eq!(referenced("jsx-reference", "$Badge"), 1);
    assert_eq!(referenced("jsx-reference", "Helpers.Card"), 0);
    assert!(
        !graph
            .nodes
            .iter()
            .any(|node| node.kind == "call" && node.label == "Card")
    );
    assert_eq!(referenced("call", "label"), 5); // imported call sites and block/case-local arrows
    assert_eq!(referenced("call", "callback"), 0); // exported mutable binding
    assert_eq!(referenced("call", "unstable"), 0); // observed reassignment
    assert_eq!(referenced("call", "changing"), 0);
    assert_eq!(referenced("call", "iterated"), 0);
    let case_call = graph
        .nodes
        .iter()
        .find(|node| node.kind == "call" && node.owner.ends_with("::choose"))
        .unwrap();
    let case_target = graph
        .nodes
        .iter()
        .find(|node| {
            Some(&node.id)
                == graph
                    .edges
                    .iter()
                    .find(|edge| edge.source == case_call.id && edge.kind == "call")
                    .map(|edge| &edge.target)
        })
        .unwrap();
    assert!(case_target.owner.ends_with("::choose::label"));
    assert!(
        graph
            .nodes
            .iter()
            .filter(|node| node.kind == "call"
                && ["::enums", "::namespaces", "::aliases"]
                    .iter()
                    .any(|owner| node.owner.ends_with(owner)))
            .all(|node| node.target.is_none())
    );
    assert!(
        !graph
            .nodes
            .iter()
            .any(|node| node.source.path.ends_with("ambient.d.ts") && node.symbol.is_some())
    );
    assert!(
        graph
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.message.contains("TypeScript import"))
    );
    assert!(
        graph
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.message.contains("unresolved"))
    );
    assert!(!graph.edges.iter().any(|edge| edge.kind == "sequence"));

    let before_files =
        BTreeMap::from([("src/old.ts".into(), "export const run = () => 1;\n".into())]);
    let after_files =
        BTreeMap::from([("src/new.ts".into(), "export const run = () => 2;\n".into())]);
    let renamed = compare(
        &extract(&before_files),
        &extract(&after_files),
        &BTreeMap::from([("src/old.ts".into(), "src/new.ts".into())]),
    );
    let run = renamed
        .nodes
        .iter()
        .find(|node| node.label == "run")
        .unwrap();
    assert_eq!(run.status, one_sheet::model::Status::Changed);
    assert!(run.before.is_some() && run.after.is_some());
}
