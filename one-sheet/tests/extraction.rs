use one_sheet::extract::extract;
use std::collections::BTreeMap;
fn graph(files: &[(&str, &str)]) -> one_sheet::model::Graph {
    extract(
        &files
            .iter()
            .map(|(p, s)| (p.to_string(), s.to_string()))
            .collect::<BTreeMap<_, _>>(),
    )
}
fn calls(g: &one_sheet::model::Graph) -> Vec<(String, String)> {
    g.edges
        .iter()
        .filter(|e| e.kind == "call")
        .map(|e| {
            let a = g.nodes.iter().find(|n| n.id == e.source).unwrap();
            let b = g.nodes.iter().find(|n| n.id == e.target).unwrap();
            (a.label.clone(), b.label.clone())
        })
        .collect()
}
#[test]
fn python_workflow_preserves_imports_scopes_and_comprehension_bindings() {
    let g = graph(&[
        (
            "pkg/example.py",
            "from .helper import send\ndef save(): pass\ndef run(xs, value):\n if value:\n  return send(value)\n [(save(), parts()) for x in save() if save() for (save, *parts), y in save()]\n save()\ndef captures(value):\n match value:\n  case {'callback': send, **rest}:\n   send()\n",
        ),
        ("pkg/helper.py", "def send(value): return value\n"),
    ]);
    assert_eq!(
        calls(&g),
        vec![
            ("send".into(), "send".into()),
            ("save".into(), "save".into()),
            ("save".into(), "save".into())
        ]
    );
    assert!(g.nodes.iter().any(|n| n.kind == "branch"));
    assert!(g.nodes.iter().any(|n| n.kind == "return"));
    assert!(!g.edges.iter().any(|e| e.kind == "sequence"));
    let a = graph(&[("a.py", "from b import VALUE\nx = VALUE\n")]);
    let b = graph(&[("a.py", "from c import VALUE\nx = VALUE\n")]);
    assert_ne!(a.nodes[0].fingerprint, b.nodes[0].fingerprint);
    let wildcard = graph(&[
        (
            "wildcard.py",
            "def save(): pass\nfrom other import *\ndef run(): save()\n",
        ),
        (
            "caller.py",
            "from wildcard import save\ndef call(): save()\n",
        ),
    ]);
    assert!(calls(&wildcard).is_empty());
    assert!(
        wildcard
            .diagnostics
            .iter()
            .any(|d| d.message.contains("Wildcard import"))
    );
}
#[test]
fn go_workflow_resolves_same_package_and_preserves_named_result_shadowing() {
    let g = graph(&[
        (
            "mail/send.go",
            "package mail\nfunc Send() { save(); c.save() }\nfunc result() (save func()) { save(); return }\nfunc unbound() func(save func()) { save(); return nil }\n",
        ),
        (
            "mail/save.go",
            "package mail\nfunc save() {}\nfunc (c *Client) save() {}\n",
        ),
        ("other/save.go", "package mail\nfunc save() {}\n"),
    ]);
    assert_eq!(
        calls(&g),
        vec![
            ("save".into(), "save".into()),
            ("save".into(), "save".into())
        ]
    );
    assert!(
        g.nodes
            .iter()
            .any(|n| n.label == "c.save" && n.target.is_none())
    );
    assert!(g.nodes.iter().any(|n| n.label == "Client.save"));
}
#[test]
fn rust_workflow_resolves_inline_modules_and_inherent_associated_functions() {
    let g = graph(&[(
        "src/lib.rs",
        "fn save() {}\nmod mail { fn save() {} pub fn send() { save(); super::save(); } }\nimpl Client { fn build() -> Self { todo!() } fn new() -> Self { Self::build() } fn send(&self) { self.save(); } }\nfn run() { mail::send(); Client::new(); }\n",
    )]);
    let result: std::collections::BTreeSet<_> = calls(&g).into_iter().collect();
    assert_eq!(
        result,
        [
            ("save", "mail::save"),
            ("super::save", "save"),
            ("Self::build", "Client::build"),
            ("mail::send", "mail::send"),
            ("Client::new", "Client::new")
        ]
        .into_iter()
        .map(|(a, b)| (a.into(), b.into()))
        .collect()
    );
    assert!(
        g.diagnostics
            .iter()
            .any(|d| d.message.contains("macro_invocation"))
    );
}
#[test]
fn normalization_and_atomic_failure_preserve_evidence() {
    let a = graph(&[("a.py", "def f():\n \"old\"\n return 1\n")]);
    let b = graph(&[("a.py", "def f( ):\n \"new\"\n return (1)\n")]);
    assert_eq!(
        a.nodes
            .iter()
            .find(|n| n.kind == "function")
            .unwrap()
            .fingerprint,
        b.nodes
            .iter()
            .find(|n| n.kind == "function")
            .unwrap()
            .fingerprint
    );
    let executable = graph(&[(
        "a.py",
        "def save(): pass\ndef run():\n f'{save()}'\n if True:\n  'runtime text'\n b'bytes'\n",
    )]);
    assert_eq!(calls(&executable), vec![("save".into(), "save".into())]);
    let changed = graph(&[(
        "a.py",
        "def save(): pass\ndef run():\n f'{save() + 1}'\n if True:\n  'different runtime text'\n b'different bytes'\n",
    )]);
    assert_ne!(
        executable
            .nodes
            .iter()
            .find(|n| n.label == "run")
            .unwrap()
            .fingerprint,
        changed
            .nodes
            .iter()
            .find(|n| n.label == "run")
            .unwrap()
            .fingerprint
    );
    let g = graph(&[("bad.py", "def broken("), ("ok.py", "def ok(): pass\n")]);
    assert!(!g.nodes.iter().any(|n| n.source.path == "bad.py"));
    assert!(g.nodes.iter().any(|n| n.label == "ok"));
    assert!(g.diagnostics.iter().any(|d| d.path == "bad.py"));
    assert!(g.omitted_paths.contains("bad.py"));
    let deep = format!("def f():\n return {}\n", vec!["1"; 400].join(" + "));
    let g = graph(&[("deep.py", &deep), ("ok.py", "def ok(): pass\n")]);
    assert!(g.diagnostics.iter().any(|d| d.path == "deep.py"));
    assert!(g.omitted_paths.contains("deep.py"));
    assert!(!g.nodes.iter().any(|n| n.source.path == "deep.py"));
    assert!(g.nodes.iter().any(|n| n.label == "ok"));
}

#[test]
fn python_field_binding_targets_do_not_restore_imported_call_resolution() {
    for target in [
        "for worker.run in values:\n  pass",
        "with factory() as worker.run:\n  pass",
    ] {
        let source = format!("import worker\ndef submit(values):\n {target}\n worker.run()\n");
        let g = graph(&[("caller.py", &source), ("worker.py", "def run(): pass\n")]);
        assert!(
            calls(&g).is_empty(),
            "field binding claimed the original imported call: {target}"
        );
    }
}
