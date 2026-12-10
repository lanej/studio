//! Language-neutral reference context through captured evidence and the real CLI.
use one_sheet::{
    model::{Acquired, Provenance},
    session,
};
use serde_json::{Value, json};
use std::{collections::BTreeMap, fs, path::Path, process::Command};
fn capture(before: BTreeMap<String, String>, after: BTreeMap<String, String>) -> session::Analysis {
    session::create(Acquired {
        provenance: Provenance {
            url: "https://github.com/pr-flow-fixture/references/pull/1".into(),
            repository: "pr-flow-fixture/references".into(),
            title: "Report job completion".into(),
            number: 1,
            base_sha: "a".repeat(40),
            merge_base_sha: "a".repeat(40),
            head_sha: "b".repeat(40),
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
fn snapshot(dir: &Path) -> BTreeMap<String, String> {
    fs::read_dir(dir)
        .unwrap()
        .map(|e| {
            let e = e.unwrap();
            (
                e.file_name().to_str().unwrap().into(),
                fs::read_to_string(e.path()).unwrap(),
            )
        })
        .collect()
}
fn run(args: &[&str]) -> Value {
    let out = Command::new(env!("CARGO_BIN_EXE_one-sheet"))
        .args(args)
        .env("PATH", "")
        .env("XDG_CACHE_HOME", "/nonexistent/pr-flow-reference-test")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).unwrap()
}
fn acceptance(language: &str) {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/references")
        .join(language);
    let a = capture(
        snapshot(&fixture.join("before")),
        snapshot(&fixture.join("after")),
    );
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().join("analysis");
    session::save(&a, &dir).unwrap();
    let path = a.source_paths.after.first().unwrap();
    let request = json!({"seeds":[{"path":path}],"depth":0,"reference_limit":1000});
    let rp = temp.path().join("request.json");
    fs::write(&rp, request.to_string()).unwrap();
    let out = run(&[
        "focus",
        dir.to_str().unwrap(),
        "--request",
        rp.to_str().unwrap(),
    ]);
    let refs = out["reference_context"]["records"].as_array().unwrap();
    assert_eq!(out["reference_context"]["available"], true);
    for kind in [
        "receiver_member",
        "receiver_binding",
        "callback_argument",
        "callback_invocation",
    ] {
        assert!(
            refs.iter().any(|r| r["kind"] == kind),
            "{language} missing {kind}: {}",
            serde_json::to_string_pretty(&out).unwrap()
        );
    }
    assert!(
        refs.iter().any(|r| r["kind"] == "callback_argument"
            && !r["candidates"].as_array().unwrap().is_empty()
            && !r["supports"].as_array().unwrap().is_empty()),
        "{language}: no supported callback handoff: {refs:?}"
    );
    assert!(
        refs.iter()
            .any(|r| r["kind"] == "receiver_member"
                && !r["candidates"].as_array().unwrap().is_empty()),
        "{language}: no receiver target"
    );
    assert!(refs.iter().all(|r| r["uncertainty"].is_string()));
    let (receiver, worker_target, callback) = match language {
        "python" => ("self.worker.run", "Worker.run", "self.finish"),
        "go" => ("j.worker.Run", "Worker.Run", "j.Finish"),
        "rust" => ("self.worker.run", "Worker::run", "Self::finish"),
        _ => ("this.worker.run", "run", "this.finish.bind(this)"),
    };
    let candidate_label = |id: &str| a.graph.nodes.iter().find(|n| n.id == id).unwrap();
    let nested = refs
        .iter()
        .find(|r| r["revision"] == "after" && r["expression"] == receiver)
        .unwrap();
    assert_eq!(nested["kind"], "receiver_member");
    assert_eq!(
        nested["candidates"].as_array().unwrap().len(),
        1,
        "{language}: {nested}"
    );
    let target = candidate_label(nested["candidates"][0].as_str().unwrap());
    assert_eq!(target.label, worker_target);
    assert!(target.owner.contains("Worker"));
    let arg = refs
        .iter()
        .find(|r| {
            r["revision"] == "after"
                && r["kind"] == "callback_argument"
                && r["expression"] == callback
        })
        .unwrap();
    assert_eq!(arg["candidates"].as_array().unwrap().len(), 1);
    let target = candidate_label(arg["candidates"][0].as_str().unwrap());
    assert!(target.owner.contains("Job"));
    assert!(target.label.to_lowercase().ends_with("finish"));
    let supporting: Vec<_> = arg["supports"]
        .as_array()
        .unwrap()
        .iter()
        .map(|id| refs.iter().find(|r| r["id"] == *id).unwrap())
        .collect();
    assert!(
        supporting.iter().any(|r| r["kind"] == "receiver_binding"
            && r["expression"].as_str().unwrap().contains("done"))
    );
    assert!(supporting.iter().any(|r| r["kind"] == "callback_invocation"
        && r["expression"].as_str().unwrap().ends_with(".done")));
    let before = refs
        .iter()
        .find(|r| {
            r["revision"] == "before"
                && r["kind"] == "callback_argument"
                && !r["candidates"].as_array().unwrap().is_empty()
        })
        .unwrap();
    assert!(
        candidate_label(before["candidates"][0].as_str().unwrap())
            .label
            .to_lowercase()
            .ends_with("complete")
    );
    for r in refs {
        for support in r["supports"].as_array().unwrap() {
            assert!(
                refs.iter()
                    .any(|other| other["id"] == *support && other["revision"] == r["revision"])
            );
        }
    }

    let first = run(&[
        "focus",
        dir.to_str().unwrap(),
        "--request",
        rp.to_str().unwrap(),
        "--verbose",
    ]);
    assert_eq!(first["reference_context"], out["reference_context"]);
    if let Some(root) = std::env::var_os("ONE_SHEET_REFERENCE_OUTPUT") {
        let target = Path::new(&root).join(language);
        fs::create_dir_all(&target).unwrap();
        session::save(&a, &target.join("analysis")).unwrap();
        fs::write(
            target.join("focus.json"),
            serde_json::to_vec_pretty(&out).unwrap(),
        )
        .unwrap();
        fs::write(
            target.join("request.json"),
            serde_json::to_vec_pretty(&request).unwrap(),
        )
        .unwrap();
    }
}
#[test]
fn python_reference_acceptance() {
    acceptance("python")
}
#[test]
fn go_reference_acceptance() {
    acceptance("go")
}
#[test]
fn rust_reference_acceptance() {
    acceptance("rust")
}
#[test]
fn typescript_reference_acceptance() {
    acceptance("typescript")
}
#[test]
fn tsx_reference_acceptance() {
    acceptance("tsx")
}
fn python_graph(source: &str) -> one_sheet::model::Graph {
    one_sheet::extract::extract(&BTreeMap::from([("sample.py".into(), source.into())]))
}
#[test]
fn uncertain_python_bindings_do_not_acquire_receiver_targets() {
    let cases = [
        (
            "class Parser:\n def reset(self): pass\nclass C:\n def __init__(self, Parser): self.p=Parser()\n def run(self): self.p.reset()\n",
            "self.p.reset",
        ),
        (
            "class Parser:\n def reset(self): pass\nclass C:\n def __init__(self, other): other.p=Parser()\n def run(self): self.p.reset()\n",
            "self.p.reset",
        ),
        (
            "class Parser:\n def reset(self): pass\nclass C:\n def __init__(self):\n  self.p=Parser()\n  self.p=unknown()\n def run(self): self.p.reset()\n",
            "self.p.reset",
        ),
        (
            "class C:\n def finish(self): pass\n def run(self):\n  self.finish=unknown\n  self.finish()\n",
            "self.finish",
        ),
        (
            "class C:\n def finish(self): pass\nclass C:\n def run(self): self.finish()\n",
            "self.finish",
        ),
        (
            "class C(Base):\n def finish(self): pass\n def run(self): self.finish()\n",
            "self.finish",
        ),
        (
            "class C:\n def finish(self): pass\n def run(self):\n  def inner(self): self.finish()\n",
            "self.finish",
        ),
        (
            "class C:\n def finish(self): pass\n def run(self): self.finish()\nC.finish=replacement\n",
            "self.finish",
        ),
    ];
    for (source, expression) in cases {
        let g = python_graph(source);
        let facts: Vec<_> = g
            .references
            .iter()
            .filter(|r| r.expression == expression)
            .collect();
        assert!(!facts.is_empty(), "missing retained context for {source}");
        assert!(
            facts.iter().all(|r| r.candidates.is_empty()),
            "false target for {source}: {facts:?}"
        );
    }
}
#[test]
fn field_reads_are_not_callback_invocations_and_unknown_keywords_do_not_bind() {
    let g = python_graph(
        "class Worker:\n def __init__(self, done): self.done=done\n def run(self): self.done()\nclass Job:\n def finish(self): pass\n def run(self):\n  worker=Worker(wrong=self.finish)\n  return self.worker\n",
    );
    assert!(
        g.references
            .iter()
            .any(|r| r.expression == "self.worker" && r.kind == "receiver_member")
    );
    let arg = g
        .references
        .iter()
        .find(|r| r.kind == "callback_argument")
        .unwrap();
    assert!(arg.supports.is_empty());
}
#[test]
fn imported_constructor_and_shadowed_import_keep_distinct_context() {
    let files=BTreeMap::from([
  ("pkg/worker.py".into(),"class Worker:\n def __init__(self, done): self.done=done\n def run(self): self.done()\n".into()),
  ("pkg/job.py".into(),"from .worker import Worker\nclass Job:\n def finish(self): pass\n def __init__(self): self.worker=Worker(self.finish)\n def run(self): self.worker.run()\n def shadow(self, Worker):\n  self.other=Worker(self.finish)\n  self.other.run()\n".into())]);
    let g = one_sheet::extract::extract(&files);
    let lookup = |expr: &str| g.references.iter().find(|r| r.expression == expr).unwrap();
    assert_eq!(lookup("self.worker.run").candidates.len(), 1);
    assert!(lookup("self.other.run").candidates.is_empty());
}
#[test]
fn focus_paginates_context_without_changing_resolved_traversal() {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/references/python");
    let a = capture(
        snapshot(&fixture.join("before")),
        snapshot(&fixture.join("after")),
    );
    let request = |offset, limit| {
        serde_json::from_value(json!({"seeds":[{"symbol":"Job.__init__"}],"depth":0,"reference_offset":offset,"reference_limit":limit})).unwrap()
    };
    let all = one_sheet::query::focus(&a, request(0, 1000), false).unwrap();
    let first = one_sheet::query::focus(&a, request(0, 1), false).unwrap();
    assert_eq!(first["reference_context"]["next_offset"], 1);
    assert_eq!(
        first["reference_context"]["records"][0],
        all["reference_context"]["records"][0]
    );
    let second = one_sheet::query::focus(&a, request(1, 1), false).unwrap();
    assert_eq!(
        second["reference_context"]["records"][0],
        all["reference_context"]["records"][1]
    );
    assert_eq!(first["nodes"], all["nodes"]);
    assert_eq!(first["edges"], all["edges"]);
    assert_eq!(first["boundary"], all["boundary"]);
    assert!(one_sheet::query::focus(&a, request(0, 0), false).is_err());
}
#[test]
fn historical_captures_retain_identity_and_report_unavailable_context() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    for path in [
        "examples/acceptance/python",
        "examples/service-interactions/python/analysis",
    ] {
        let a = session::load(&root.join(path)).unwrap();
        assert!(a.schema_version < 5);
        let req = serde_json::from_value(json!({"seeds":[a.graph.nodes[0].id],"depth":0})).unwrap();
        let out = one_sheet::query::focus(&a, req, false).unwrap();
        assert_eq!(out["reference_context"]["available"], false);
        assert!(
            out["reference_context"]["reason"]
                .as_str()
                .unwrap()
                .contains("recapture")
        );
    }
}
#[test]
fn stored_data_and_overwritten_callbacks_are_not_handoffs() {
    let data = python_graph(
        "class Person:\n def __init__(self, name): self.name=name\ndef make(name): return Person(name)\n",
    );
    assert!(
        !data
            .references
            .iter()
            .any(|r| r.kind == "callback_argument")
    );
    for body in [
        "done=other\n  self.done=done",
        "self.done=done\n  self.done=other",
    ] {
        let source = format!(
            "class Worker:\n def __init__(self, done):\n  {body}\n def run(self): self.done()\nclass Job:\n def finish(self): pass\n def run(self): Worker(self.finish)\n"
        );
        let g = python_graph(&source);
        let arg = g
            .references
            .iter()
            .find(|r| r.kind == "callback_argument")
            .unwrap();
        assert!(arg.supports.is_empty(), "overwritten callback: {arg:?}");
    }
}
#[test]
fn closure_capture_and_pattern_shadowing_do_not_infer_targets() {
    let cases = [
        (
            "case.py",
            "class C:\n def finish(self): pass\n def run(self): return lambda: self.finish()\n",
            "self.finish",
        ),
        (
            "case.go",
            "package p\ntype C struct{}\nfunc (c *C) Finish() {}\nfunc (c *C) Run() { _ = func(){ c.Finish() } }\n",
            "c.Finish",
        ),
        (
            "case.rs",
            "struct C; impl C { fn finish(&self) {} fn run(&self) { let f=||self.finish(); } }",
            "self.finish",
        ),
        (
            "case.ts",
            "class C { finish(){} run(){ return ()=>this.finish(); } }",
            "this.finish",
        ),
        (
            "case.tsx",
            "class C { finish(){} run(){ return ()=>this.finish(); } }",
            "this.finish",
        ),
    ];
    for (path, source, expr) in cases {
        let g = one_sheet::extract::extract(&BTreeMap::from([(path.into(), source.into())]));
        assert!(
            g.references
                .iter()
                .filter(|r| r.expression == expr)
                .all(|r| r.candidates.is_empty()),
            "{path}: captured receiver inferred"
        );
    }
    let source = "class Worker:\n def run(self): pass\nclass Job:\n def __init__(self, supplied):\n  Worker, other = supplied\n  self.worker=Worker()\n def run(self): self.worker.run()\n";
    let g = python_graph(source);
    assert!(
        g.references
            .iter()
            .find(|r| r.expression == "self.worker.run")
            .unwrap()
            .candidates
            .is_empty()
    );
}
#[test]
fn each_language_keeps_ambiguous_receiver_context_uncertain() {
    let cases = [
        (
            "case.go",
            "package p\ntype Worker struct{}\nfunc (w *Worker) Run(){}\ntype Job struct{worker Worker}\nfunc (j *Job) Run(){ j.worker=Worker{};j.worker=unknown();j.worker.Run() }",
            "j.worker.Run",
        ),
        (
            "case.rs",
            "struct Worker; impl Worker {fn run(&self){}} struct Job { worker:Worker } impl Job {fn new()->Self {Self{worker:Worker::new()}} fn run(&self){self.worker.run();}}",
            "self.worker.run",
        ),
        (
            "case.ts",
            "class Worker {run(){}} class Job {worker:Worker;constructor(Worker:any){this.worker=new Worker();}run(){this.worker.run();}}",
            "this.worker.run",
        ),
        (
            "case.tsx",
            "class Worker {run(){}} class Job {worker:Worker;constructor(Worker:any){this.worker=new Worker();}run(){this.worker.run();}}",
            "this.worker.run",
        ),
        (
            "case.ts",
            "class Job {finish(){} run(){this.finish();}} Job.prototype.finish=replacement;",
            "this.finish",
        ),
        (
            "case.ts",
            "class Worker {run(){}} class Job {worker:Worker;constructor(supplied:any){const {Worker}=supplied;this.worker=new Worker();}run(){this.worker.run();}}",
            "this.worker.run",
        ),
    ];
    for (path, source, expr) in cases {
        let g = one_sheet::extract::extract(&BTreeMap::from([(path.into(), source.into())]));
        let f = g
            .references
            .iter()
            .find(|r| r.expression == expr)
            .unwrap_or_else(|| panic!("{path}: missing context {expr}"));
        assert!(f.candidates.is_empty(), "{path}: false association {f:?}");
    }
}
#[test]
fn deletion_and_nested_field_writes_invalidate_member_association() {
    for mutation in [
        "del self.worker",
        "self.worker.reset=replacement",
        "setattr(self, 'worker', other)",
    ] {
        let source = format!(
            "class Worker:\n def reset(self): pass\nclass Job:\n def __init__(self): self.worker=Worker()\n def run(self):\n  {mutation}\n  self.worker.reset()\n"
        );
        let g = python_graph(&source);
        assert!(
            g.references
                .iter()
                .filter(|r| r.expression == "self.worker.reset")
                .all(|r| r.candidates.is_empty()),
            "{source}"
        );
    }
}
#[test]
fn explicit_constructor_handoff_survives_inherited_dispatch_uncertainty() {
    let g = python_graph(
        "class Worker(Base):\n def __init__(self, done): self.done=done\n def run(self): self.done()\nclass Job(Base):\n def finish(self): pass\n def run(self): Worker(self.finish)\n",
    );
    let arg = g
        .references
        .iter()
        .find(|r| r.kind == "callback_argument")
        .unwrap();
    assert!(arg.candidates.is_empty());
    assert!(arg.supports.iter().any(|id| {
        g.references
            .iter()
            .any(|r| r.id == *id && r.kind == "callback_invocation")
    }));
}
#[test]
fn static_fields_are_not_instance_bindings_and_bound_methods_stay_explicit() {
    for ext in ["ts", "tsx"] {
        let files=BTreeMap::from([(format!("case.{ext}"),"class Worker { run(){} } class Job { static worker=new Worker(); run(){this.worker.run();} }".into())]);
        let g = one_sheet::extract::extract(&files);
        assert!(
            g.references
                .iter()
                .find(|r| r.expression == "this.worker.run")
                .unwrap()
                .candidates
                .is_empty()
        );
    }
}
#[test]
fn same_line_occurrences_keep_distinct_identity() {
    let g = python_graph(
        "class Sink:\n def __init__(self, done): self.done=done\n def run(self): self.done()\nclass Job:\n def finish(self): pass\n def run(self): Sink(self.finish); Sink(self.finish)\n",
    );
    let args: Vec<_> = g
        .references
        .iter()
        .filter(|r| r.kind == "callback_argument" && r.expression == "self.finish")
        .collect();
    assert_eq!(args.len(), 2);
    assert_ne!(args[0].id, args[1].id);
}
#[test]
fn context_exclusions_and_validation_preserve_revision_ownership() {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/references/python");
    let a = capture(
        snapshot(&fixture.join("before")),
        snapshot(&fixture.join("after")),
    );
    let request=serde_json::from_value(json!({"seeds":[{"symbol":"Worker.run"}],"exclude":[{"symbol":"Job.__init__"}],"depth":0,"reference_limit":1000})).unwrap();
    let out = one_sheet::query::focus(&a, request, false).unwrap();
    let excluded = a
        .graph
        .nodes
        .iter()
        .find(|n| n.label == "Job.__init__")
        .unwrap();
    assert!(
        out["reference_context"]["records"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["owner"] != excluded.id)
    );
    let mut invalid = a.clone();
    let other = invalid
        .graph
        .reference_context
        .iter()
        .find(|r| r.revision == "before")
        .unwrap()
        .id
        .clone();
    let fact = invalid
        .graph
        .reference_context
        .iter_mut()
        .find(|r| r.revision == "after")
        .unwrap();
    fact.supports.push(other);
    assert!(one_sheet::query::validate(&invalid).is_err());
    let mut invalid = a;
    invalid.graph.reference_context[0].source.end_line = usize::MAX;
    assert!(one_sheet::query::validate(&invalid).is_err());
}
#[test]
fn argument_binding_and_other_receiver_calls_do_not_invent_handoffs() {
    for call in [
        "Worker(self.finish, done=self.other)",
        "Worker(self.finish, wrong=self.other)",
        "Worker(*args)",
    ] {
        let source = format!(
            "class Worker:\n def __init__(self, done): self.done=done\n def run(self): self.done()\nclass Job:\n def finish(self): pass\n def other(self): pass\n def run(self): {call}\n"
        );
        let g = python_graph(&source);
        assert!(
            g.references
                .iter()
                .filter(|r| r.kind == "callback_argument")
                .all(|r| r.supports.is_empty()),
            "{call}"
        );
    }
    let g = python_graph(
        "class Worker:\n def __init__(self, done): self.done=done\n def run(self, other): other.done()\nclass Job:\n def finish(self): pass\n def run(self): Worker(self.finish)\n",
    );
    for arg in g
        .references
        .iter()
        .filter(|r| r.kind == "callback_argument")
    {
        assert!(
            arg.supports.iter().all(|id| g
                .references
                .iter()
                .find(|r| &r.id == id)
                .unwrap()
                .expression
                != "other.done"),
            "other.done is not the stored callback"
        );
    }
}
#[test]
fn python_non_assignment_bindings_cannot_supply_constructor_candidates() {
    let cases = [
        "for Worker in factories:\n   self.worker = Worker()",
        "import external as Worker\n  self.worker = Worker()",
        "from external import Factory as Worker\n  self.worker = Worker()",
        "with factory() as Worker:\n   self.worker = Worker()",
        "try:\n   factory()\n  except Exception as Worker:\n   self.worker = Worker()",
        "if (Worker := factory()):\n   self.worker = Worker()",
        "match factories:\n   case Worker:\n    self.worker = Worker()",
    ];
    for (i, binding) in cases.iter().enumerate() {
        let source = format!(
            "class Worker:\n def run(self): pass\nclass Job:\n def create(self, factories):\n  {binding}\n def run(self): self.worker.run()\n"
        );
        let files = BTreeMap::from([("sample.py".into(), source)]);
        let a = capture(files.clone(), files);
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("analysis");
        session::save(&a, &dir).unwrap();
        let request = temp.path().join("request.json");
        fs::write(
            &request,
            json!({"seeds":[{"symbol":"Job.run"}],"depth":0,"reference_limit":1000}).to_string(),
        )
        .unwrap();
        let out = run(&[
            "focus",
            dir.to_str().unwrap(),
            "--request",
            request.to_str().unwrap(),
        ]);
        let refs = out["reference_context"]["records"].as_array().unwrap();
        let member = refs
            .iter()
            .find(|r| r["revision"] == "after" && r["expression"] == "self.worker.run")
            .unwrap();
        assert!(
            member["candidates"].as_array().unwrap().is_empty(),
            "case {i}: binding supplied an unrelated Worker.run target: {member}"
        );
    }
}
#[test]
fn python_free_parameters_and_invalid_receivers_keep_independent_callbacks() {
    let source = "def done(): pass\ndef register(callback): pass\ndef submit(value): register(done)\ndef submit_no_parameter(): register(done)\nclass Submitter:\n def submit(self, value):\n  self = value\n  register(done)\n";
    let files = BTreeMap::from([("sample.py".into(), source.into())]);
    let a = capture(files.clone(), files);
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().join("analysis");
    session::save(&a, &dir).unwrap();
    for symbol in ["submit", "submit_no_parameter", "Submitter.submit"] {
        let request = temp.path().join("request.json");
        fs::write(
            &request,
            json!({"seeds":[{"symbol":symbol}],"depth":0,"reference_limit":1000}).to_string(),
        )
        .unwrap();
        let out = run(&[
            "focus",
            dir.to_str().unwrap(),
            "--request",
            request.to_str().unwrap(),
        ]);
        let callback = out["reference_context"]["records"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| {
                r["revision"] == "after"
                    && r["kind"] == "callback_argument"
                    && r["expression"] == "done"
            })
            .unwrap_or_else(|| panic!("{symbol}: independent callback was dropped: {out}"));
        let ids = callback["candidates"].as_array().unwrap();
        assert_eq!(ids.len(), 1);
        assert_eq!(
            a.graph
                .nodes
                .iter()
                .find(|n| n.id == ids[0].as_str().unwrap())
                .unwrap()
                .label,
            "done"
        );
    }
}
#[test]
fn python_nested_and_comprehension_bindings_stay_in_their_own_scope() {
    for local in [
        "def helper():\n   from external import Worker",
        "[Worker for Worker in factories]",
        "lambda: (Worker := factories)",
    ] {
        let source = format!(
            "class Worker:\n def run(self): pass\nclass Job:\n def create(self, factories):\n  {local}\n  self.worker=Worker()\n def run(self): self.worker.run()\n"
        );
        let g = python_graph(&source);
        let fact = g
            .references
            .iter()
            .find(|r| r.expression == "self.worker.run")
            .unwrap();
        assert_eq!(
            fact.candidates.len(),
            1,
            "scope leaked from {local}: {fact:?}"
        );
        assert_eq!(
            g.nodes
                .iter()
                .find(|n| n.id == fact.candidates[0])
                .unwrap()
                .label,
            "Worker.run"
        );
    }
    // A walrus inside a comprehension binds the enclosing function, unlike its loop target.
    let g = python_graph(
        "class Worker:\n def run(self): pass\nclass Job:\n def create(self, factories):\n  [(Worker := factory) for factory in factories]\n  self.worker=Worker()\n def run(self): self.worker.run()\n",
    );
    assert!(
        g.references
            .iter()
            .find(|r| r.expression == "self.worker.run")
            .unwrap()
            .candidates
            .is_empty()
    );
}
#[test]
fn python_non_assignment_receiver_field_writes_invalidate_constructor_support() {
    for binding in [
        "for self.worker in values:\n   pass",
        "for other, self.worker in values:\n   pass",
        "with factory() as self.worker:\n   pass",
        "[item for self.worker in values]",
    ] {
        let source = format!(
            "class Worker:\n def run(self): pass\nclass Job:\n def __init__(self): self.worker=Worker()\n def run(self, values):\n  {binding}\n  self.worker.run()\n"
        );
        let g = python_graph(&source);
        let member = g
            .references
            .iter()
            .find(|r| r.expression == "self.worker.run")
            .unwrap();
        assert!(
            member.candidates.is_empty(),
            "field mutation ignored: {binding}: {member:?}"
        );
    }
}
#[test]
fn comprehension_receiver_shadowing_is_local_and_outer_iterable_keeps_enclosing_scope() {
    let g = python_graph(
        "def register(callback): return []\nclass Job:\n def finish(self): pass\n def run(self, values):\n  [register(self.finish) for self in values]\n  [item for self in register(self.finish)]\n  register(self.finish)\n",
    );
    let args: Vec<_> = g
        .references
        .iter()
        .filter(|r| r.kind == "callback_argument" && r.expression == "self.finish")
        .collect();
    assert!(
        !args.iter().any(|r| r.source.line == 5),
        "comprehension-local self acquired outer receiver target"
    );
    for line in [6, 7] {
        let arg = args.iter().find(|r| r.source.line == line).unwrap();
        assert_eq!(arg.candidates.len(), 1);
        assert_eq!(
            g.nodes
                .iter()
                .find(|n| n.id == arg.candidates[0])
                .unwrap()
                .label,
            "Job.finish"
        );
    }
}
