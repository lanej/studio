//! Bounded source associations, deliberately separate from resolved call edges.
use crate::model::{Graph, ReferenceContext, Source, digest};
use std::collections::{BTreeMap, BTreeSet};
use tree_sitter::Node;

#[derive(Clone, Debug)]
struct Function {
    id: String,
    name: String,
    class: Option<String>,
    receiver: String,
    params: Vec<String>,
    unsafe_binding: bool,
    returns: String,
    shadowed: BTreeSet<String>,
    mutated: BTreeSet<String>,
    start: usize,
    end: usize,
}
#[derive(Clone, Debug)]
struct Draft {
    fact: ReferenceContext,
    class: Option<String>,
    receiver: String,
    member: String,
    value: String,
    callee: String,
    argument: Option<usize>,
    keyword: Option<String>,
    invoked: bool,
    call_arguments: Vec<Option<String>>,
    local_shadowed: BTreeSet<String>,
}
#[derive(Clone, Debug, Default)]
pub(crate) struct Unit {
    path: String,
    package: String,
    functions: Vec<Function>,
    types: BTreeSet<String>,
    hazardous: BTreeSet<String>,
    inherited: BTreeSet<String>,
    imports: BTreeMap<String, String>,
    rebound: BTreeSet<String>,
    wildcard: bool,
    drafts: Vec<Draft>,
}
fn children(n: Node<'_>) -> Vec<Node<'_>> {
    let mut c = n.walk();
    n.named_children(&mut c).collect()
}
fn walk(n: Node<'_>) -> Vec<Node<'_>> {
    let mut all = vec![];
    let mut pending = vec![n];
    while let Some(n) = pending.pop() {
        all.push(n);
        pending.extend(children(n).into_iter().rev());
    }
    all
}
fn text<'a>(n: Node<'_>, s: &'a str) -> &'a str {
    &s[n.byte_range()]
}
fn field<'a>(n: Node<'a>, names: &[&str]) -> Option<Node<'a>> {
    names.iter().find_map(|name| n.child_by_field_name(name))
}
fn ft(n: Node<'_>, names: &[&str], s: &str) -> String {
    field(n, names)
        .map(|n| text(n, s).to_string())
        .unwrap_or_default()
}
fn location(path: &str, n: Node<'_>) -> Source {
    Source {
        path: path.into(),
        line: n.start_position().row + 1,
        end_line: (n.end_position().row + usize::from(n.end_position().column > 0))
            .max(n.start_position().row + 1),
    }
}
fn member(n: Node<'_>, s: &str) -> Option<(String, String)> {
    if !matches!(
        n.kind(),
        "attribute" | "selector_expression" | "field_expression" | "member_expression"
    ) {
        return None;
    }
    let receiver = ft(n, &["object", "operand", "value", "argument"], s);
    let name = ft(n, &["attribute", "field", "property"], s);
    (!receiver.is_empty() && !name.is_empty()).then_some((receiver, name))
}
fn function(n: Node<'_>) -> bool {
    matches!(
        n.kind(),
        "function_definition"
            | "function_declaration"
            | "method_declaration"
            | "function_item"
            | "method_definition"
            | "arrow_function"
            | "function_expression"
    )
}
fn class(n: Node<'_>, s: &str) -> Option<String> {
    let mut p = n.parent();
    while let Some(n) = p {
        if function(n) {
            return None;
        }
        match n.kind() {
            "class_definition" | "class_declaration" | "class" => return Some(ft(n, &["name"], s)),
            "impl_item" => return Some(ft(n, &["type"], s)),
            _ => {}
        }
        p = n.parent();
    }
    None
}
fn clean_type(s: &str) -> String {
    s.trim()
        .trim_start_matches(['&', '*'])
        .trim_start_matches("mut ")
        .split('<')
        .next()
        .unwrap_or(s)
        .trim()
        .to_string()
}
fn parameters(n: Node<'_>, s: &str) -> (Vec<String>, bool) {
    let Some(params) = field(n, &["parameters"]) else {
        return (vec![], false);
    };
    let mut names = vec![];
    let mut unsafe_binding = false;
    for p in children(params) {
        let raw = text(p, s);
        if raw == "self" || raw == "&self" || raw == "&mut self" {
            names.push("self".into());
            continue;
        }
        let name = if p.kind() == "identifier" {
            raw.into()
        } else {
            ft(p, &["name", "pattern"], s)
        };
        if name.is_empty()
            || !name.chars().all(|c| c.is_alphanumeric() || c == '_')
            || raw.contains("...")
            || raw.starts_with('*')
        {
            unsafe_binding = true;
        }
        if !name.is_empty() {
            names.push(name);
        }
    }
    (names, unsafe_binding)
}
fn owner<'a>(unit: &'a Unit, n: Node<'_>) -> Option<&'a Function> {
    let mut parent = n.parent();
    while let Some(p) = parent {
        if matches!(
            p.kind(),
            "lambda"
                | "closure_expression"
                | "func_literal"
                | "arrow_function"
                | "function_expression"
        ) {
            return None;
        }
        parent = p.parent();
    }
    unit.functions
        .iter()
        .filter(|f| n.start_byte() >= f.start && n.end_byte() <= f.end)
        .min_by_key(|f| f.end - f.start)
}
fn draft(unit: &Unit, n: Node<'_>, s: &str, kind: &str) -> Option<Draft> {
    let f = owner(unit, n)?;
    let mut local_shadowed = BTreeSet::new();
    if unit.path.ends_with(".py") {
        let mut parent = n.parent();
        while let Some(p) = parent {
            if function(p) {
                break;
            }
            if matches!(
                p.kind(),
                "list_comprehension"
                    | "set_comprehension"
                    | "dictionary_comprehension"
                    | "generator_expression"
            ) {
                let clauses: Vec<_> = children(p)
                    .into_iter()
                    .filter(|v| v.kind() == "for_in_clause")
                    .collect();
                let outer_iter = clauses
                    .first()
                    .and_then(|clause| field(*clause, &["right"]));
                if !outer_iter.is_some_and(|iter| {
                    n.start_byte() >= iter.start_byte() && n.end_byte() <= iter.end_byte()
                }) {
                    for clause in clauses {
                        if let Some(left) = field(clause, &["left"]) {
                            let mut targets = vec![left];
                            while let Some(target) = targets.pop() {
                                if target.kind() == "identifier" {
                                    local_shadowed.insert(text(target, s).into());
                                } else if !matches!(target.kind(), "attribute" | "subscript") {
                                    targets.extend(children(target));
                                }
                            }
                        }
                    }
                }
            }
            parent = p.parent();
        }
    }
    Some(Draft {
        local_shadowed,
        fact: ReferenceContext {
            id: format!(
                "r{}",
                &digest(format!(
                    "{}:{}:{}:{}:{}",
                    unit.path,
                    f.id,
                    kind,
                    n.start_byte(),
                    n.end_byte()
                ))[..20]
            ),
            revision: String::new(),
            owner: f.id.clone(),
            kind: kind.into(),
            expression: text(n, s).into(),
            source: location(&unit.path, n),
            candidates: vec![],
            supports: vec![],
            uncertainty: Some(
                "Source association only; runtime dispatch and execution are not established."
                    .into(),
            ),
        },
        class: f.class.clone(),
        receiver: String::new(),
        member: String::new(),
        value: String::new(),
        callee: String::new(),
        argument: None,
        keyword: None,
        invoked: false,
        call_arguments: vec![],
    })
}
fn ctor(n: Node<'_>, s: &str) -> String {
    match n.kind() {
        "call" | "call_expression" | "new_expression" => ft(n, &["function", "constructor"], s),
        "struct_expression" | "composite_literal" => ft(n, &["name", "type"], s),
        _ => String::new(),
    }
}
/// Read only already-validated parser trees. Ownership is the nearest extracted function.
pub(crate) fn collect(path: &str, s: &str, root: Node<'_>, graph: &Graph) -> Unit {
    let mut unit = Unit {
        path: path.into(),
        package: children(root)
            .into_iter()
            .find(|n| n.kind() == "package_clause")
            .map(|n| text(n, s).into())
            .unwrap_or_default(),
        ..Default::default()
    };
    let nodes = walk(root);
    for &n in &nodes {
        if matches!(
            n.kind(),
            "class_definition" | "class_declaration" | "struct_item" | "type_spec"
        ) {
            let name = ft(n, &["name"], s);
            if !name.is_empty() && !unit.types.insert(name.clone()) {
                unit.hazardous.insert(name.clone());
            }
            if n.kind() == "type_spec"
                && field(n, &["type"]).is_some_and(|v| v.kind() == "interface_type")
            {
                unit.hazardous.insert(name.clone());
            }
            if field(n, &["superclasses", "superclass"]).is_some()
                || text(n, s).contains(" extends ")
            {
                unit.inherited.insert(name.clone());
            }
            if n.parent()
                .is_some_and(|p| p.kind() == "decorated_definition")
            {
                unit.hazardous.insert(name);
            }
        }
        if n.kind() == "impl_item" && field(n, &["trait"]).is_some() {
            unit.hazardous.insert(ft(n, &["type"], s));
        }
        if matches!(
            n.kind(),
            "import_from_statement" | "import_statement" | "use_declaration"
        ) {
            let mut ancestor = n.parent();
            let mut nested = false;
            while let Some(p) = ancestor {
                if function(p) || matches!(p.kind(), "class_definition" | "class_declaration") {
                    nested = true;
                    break;
                }
                ancestor = p.parent();
            }
            if nested {
                continue;
            }
            let raw = text(n, s);
            if raw.contains('*') {
                unit.wildcard = true;
            }
            // Retain explicit import provenance; resolution below requires an exact local module.
            if n.kind() == "import_from_statement" {
                let module = ft(n, &["module_name"], s);
                for c in children(n) {
                    if Some(c.id()) == field(n, &["module_name"]).map(|n| n.id()) {
                        continue;
                    }
                    let (name, alias) = if c.kind() == "aliased_import" {
                        (ft(c, &["name"], s), ft(c, &["alias"], s))
                    } else {
                        (text(c, s).into(), text(c, s).into())
                    };
                    unit.imports.insert(alias, format!("{module}:{name}"));
                }
            } else if n.kind() == "import_statement" && path.ends_with("ts")
                || n.kind() == "import_statement" && path.ends_with("tsx")
            {
                let module = ft(n, &["source"], s).trim_matches(['\'', '"']).to_string();
                for c in walk(n)
                    .into_iter()
                    .filter(|n| n.kind() == "import_specifier")
                {
                    let name = ft(c, &["name"], s);
                    let alias = ft(c, &["alias"], s);
                    unit.imports.insert(
                        if alias.is_empty() {
                            name.clone()
                        } else {
                            alias
                        },
                        format!("{module}:{name}"),
                    );
                }
            } else if n.kind() == "use_declaration" {
                let value = raw.trim_start_matches("use ").trim_end_matches(';');
                if let Some(name) = value.split("::").last().filter(|v| !v.contains(['{', '*'])) {
                    unit.imports.insert((*name).into(), value.into());
                }
            }
        }
        if matches!(n.kind(), "class_definition" | "class_declaration" | "class") {
            let loc = location(path, n);
            let matches: Vec<_> = graph
                .nodes
                .iter()
                .filter(|v| v.kind == "class" && v.source == loc && v.label == ft(n, &["name"], s))
                .collect();
            if matches.len() == 1 {
                let cls = ft(n, &["name"], s);
                unit.functions.push(Function {
                    id: matches[0].id.clone(),
                    name: "<fields>".into(),
                    class: Some(cls),
                    receiver: if path.ends_with(".py") {
                        "self".into()
                    } else {
                        "this".into()
                    },
                    params: vec![],
                    unsafe_binding: true,
                    returns: String::new(),
                    shadowed: BTreeSet::new(),
                    mutated: BTreeSet::new(),
                    start: n.start_byte(),
                    end: n.end_byte(),
                });
            }
        }
        if function(n) {
            let loc = location(path, n);
            let name = ft(n, &["name"], s);
            let (mut params, unsafe_binding) = parameters(n, s);
            let mut cls = class(n, s);
            let receiver = if path.ends_with(".py") {
                if cls.is_some() {
                    params.first().cloned().unwrap_or_default()
                } else {
                    String::new()
                }
            } else if path.ends_with(".go") {
                let recv = field(n, &["receiver"]);
                if let Some(recv) = recv {
                    let typ = walk(recv)
                        .into_iter()
                        .find(|v| v.kind() == "type_identifier")
                        .map(|v| text(v, s))
                        .unwrap_or("");
                    cls = Some(typ.into());
                    walk(recv)
                        .into_iter()
                        .find(|v| v.kind() == "identifier")
                        .map(|v| text(v, s).into())
                        .unwrap_or_default()
                } else {
                    String::new()
                }
            } else if path.ends_with(".rs") {
                "self".into()
            } else {
                "this".into()
            };
            let matching: Vec<_> = graph
                .nodes
                .iter()
                .filter(|v| {
                    v.kind == "function"
                        && v.source == loc
                        && (name.is_empty()
                            || v.label.split(['.', ':']).next_back() == Some(name.as_str()))
                        && cls.as_ref().is_none_or(|cls| {
                            v.owner.contains(&format!(".{cls}."))
                                || v.owner.contains(&format!("::{cls}::"))
                                || v.owner.contains(&format!("::{cls}."))
                        })
                })
                .collect();
            if matching.len() != 1 {
                continue;
            }
            if cls.is_some() && params.first() == Some(&receiver) {
                params.remove(0);
            }
            let static_method =
                n.kind() == "method_definition" && text(n, s).trim_start().starts_with("static ");
            let accessor = n.kind() == "method_definition"
                && (text(n, s).trim_start().starts_with("get ")
                    || text(n, s).trim_start().starts_with("set "));
            let decorated = n
                .parent()
                .is_some_and(|p| p.kind() == "decorated_definition");
            if decorated && let Some(cls) = &cls {
                unit.hazardous.insert(cls.clone());
            }
            let extra_bindings = if path.ends_with(".py") {
                field(n, &["body"])
                    .map(|body| crate::extract::python_non_assignment_bindings(body, s))
                    .unwrap_or_default()
            } else {
                BTreeSet::new()
            };
            unit.functions.push(Function {
                id: matching[0].id.clone(),
                name: if name.is_empty() {
                    matching[0].label.clone()
                } else {
                    name
                },
                class: cls,
                receiver: if static_method {
                    String::new()
                } else {
                    receiver
                },
                params: params.clone(),
                shadowed: params
                    .iter()
                    .cloned()
                    .chain(extra_bindings.iter().cloned())
                    .collect(),
                mutated: extra_bindings,
                unsafe_binding: unsafe_binding || decorated || static_method || accessor,
                returns: ft(n, &["return_type", "result"], s),
                start: n.start_byte(),
                end: n.end_byte(),
            });
        }
    }
    if unit.wildcard {
        unit.hazardous.extend(unit.types.iter().cloned());
        unit.rebound.extend(unit.imports.keys().cloned());
    }
    for &n in &nodes {
        if n.kind() == "global_statement" {
            unit.rebound.extend(
                walk(n)
                    .into_iter()
                    .filter(|v| v.kind() == "identifier")
                    .map(|v| text(v, s).to_string()),
            );
        }
        if matches!(
            n.kind(),
            "assignment"
                | "assignment_expression"
                | "augmented_assignment"
                | "augmented_assignment_expression"
                | "short_var_declaration"
                | "assignment_statement"
                | "let_declaration"
                | "variable_declarator"
        ) {
            let left = field(n, &["left", "name", "pattern"]).map(|n| {
                if n.kind() == "expression_list" && children(n).len() == 1 {
                    children(n)[0]
                } else {
                    n
                }
            });
            let right = field(n, &["right", "value"]).map(|n| {
                if n.kind() == "expression_list" && children(n).len() == 1 {
                    children(n)[0]
                } else {
                    n
                }
            });
            if let Some(left) = left {
                if let Some((recv, name)) = member(left, s) {
                    let typ = recv.strip_suffix(".prototype").unwrap_or(&recv);
                    if unit.types.contains(typ) {
                        unit.hazardous.insert(typ.into());
                    }
                    if let Some(mut d) = draft(&unit, n, s, "receiver_binding") {
                        if owner(&unit, n).is_none_or(|f| recv != f.receiver) {
                            d.class = None;
                        }
                        d.receiver = recv;
                        d.member = name;
                        d.value = right.map(|r| text(r, s).into()).unwrap_or_default();
                        d.callee = right.map(|r| ctor(r, s)).unwrap_or_default();
                        unit.drafts.push(d);
                    }
                } else {
                    let names: Vec<_> = walk(left)
                        .into_iter()
                        .filter(|n| {
                            matches!(
                                n.kind(),
                                "identifier" | "shorthand_property_identifier_pattern"
                            )
                        })
                        .map(|n| text(n, s).to_string())
                        .collect();
                    let function_id = owner(&unit, n).map(|f| f.id.clone());
                    for name in names {
                        if let Some(id) = &function_id {
                            if let Some(f) = unit.functions.iter_mut().find(|f| &f.id == id) {
                                f.shadowed.insert(name.clone());
                                f.mutated.insert(name);
                            }
                        } else {
                            unit.rebound.insert(name);
                        }
                    }
                    for value in walk(left).into_iter().filter(|v| member(*v, s).is_some()) {
                        if let Some(mut d) = draft(&unit, n, s, "receiver_binding")
                            && let Some((receiver, member)) = member(value, s)
                        {
                            d.receiver = receiver;
                            d.member = member;
                            d.callee = String::new();
                            unit.drafts.push(d);
                        }
                    }
                }
            }
        }
        let binding_target = match n.kind() {
            "for_statement" | "for_in_clause" | "range_clause" | "for_in_statement" => {
                field(n, &["left"])
            }
            "as_pattern" => field(n, &["alias"]),
            _ => None,
        };
        if let Some(target) = binding_target {
            let mut pending = vec![target];
            while let Some(value) = pending.pop() {
                if let Some((receiver, name)) = member(value, s) {
                    if let Some(mut d) = draft(&unit, value, s, "receiver_binding") {
                        if owner(&unit, value).is_none_or(|f| f.receiver != receiver) {
                            d.class = None;
                        }
                        d.receiver = receiver;
                        d.member = name;
                        d.fact.uncertainty = Some(
                            "Non-assignment binding writes this field; its source type is unknown."
                                .into(),
                        );
                        unit.drafts.push(d);
                    }
                } else {
                    pending.extend(children(value));
                }
            }
        }
        if n.kind() == "public_field_definition"
            && let Some(value) = field(n, &["value"])
            && let Some(mut d) = draft(&unit, n, s, "receiver_binding")
        {
            if text(n, s).trim_start().starts_with("static ") {
                d.class = None;
                d.receiver = String::new();
            } else {
                d.receiver = "this".into();
            }
            d.member = ft(n, &["name"], s);
            d.value = text(value, s).into();
            d.callee = ctor(value, s);
            unit.drafts.push(d);
        }
        if matches!(
            n.kind(),
            "delete_statement" | "update_expression" | "inc_statement" | "dec_statement"
        ) {
            for value in walk(n).into_iter().filter(|v| member(*v, s).is_some()) {
                if let Some(mut d) = draft(&unit, n, s, "receiver_binding")
                    && let Some((receiver, name)) = member(value, s)
                {
                    if owner(&unit, n).is_none_or(|f| f.receiver != receiver) {
                        d.class = None;
                    }
                    d.receiver = receiver;
                    d.member = name;
                    unit.drafts.push(d);
                }
            }
        }
        // Struct/composite literal fields preserve explicit constructor/factory parameter stores.
        if matches!(
            n.kind(),
            "field_initializer" | "keyed_element" | "shorthand_field_initializer"
        ) {
            let mut parent = n.parent();
            let mut typ = String::new();
            while let Some(p) = parent {
                if matches!(p.kind(), "struct_expression" | "composite_literal") {
                    typ = ctor(p, s);
                    break;
                }
                if function(p) {
                    break;
                }
                parent = p.parent();
            }
            if !typ.is_empty()
                && let Some(mut d) = draft(&unit, n, s, "receiver_binding")
            {
                d.class = Some(if typ == "Self" {
                    d.class.clone().unwrap_or(typ.clone())
                } else {
                    clean_type(&typ)
                });
                d.member = ft(n, &["field", "key"], s);
                d.value = ft(n, &["value"], s);
                if n.kind() == "shorthand_field_initializer" {
                    d.member = text(n, s).into();
                    d.value = d.member.clone();
                }
                if d.member.is_empty() {
                    let cs = children(n);
                    if cs.len() >= 2 {
                        d.member = text(cs[0], s).into();
                        d.value = text(cs[1], s).into();
                    }
                }
                d.callee = field(n, &["value"]).map(|v| ctor(v, s)).unwrap_or_default();
                if !d.member.is_empty() {
                    unit.drafts.push(d);
                }
            }
        }
        if let Some((recv, name)) = member(n, s)
            && let Some(mut d) = draft(&unit, n, s, "receiver_member")
        {
            d.receiver = recv;
            d.member = name;
            let mut callee = n;
            while let Some(p) = callee
                .parent()
                .filter(|p| p.kind() == "parenthesized_expression")
            {
                callee = p;
            }
            d.invoked = callee
                .parent()
                .filter(|p| matches!(p.kind(), "call" | "call_expression"))
                .and_then(|p| field(p, &["function"]))
                .is_some_and(|v| v.id() == callee.id());
            // Assignment destinations are represented by their binding record.
            let is_left = n
                .parent()
                .and_then(|p| field(p, &["left"]))
                .is_some_and(|v| v.id() == n.id());
            if !is_left {
                unit.drafts.push(d);
            }
        }
        if matches!(n.kind(), "call" | "call_expression" | "new_expression") {
            let callee = ft(n, &["function", "constructor"], s);
            if matches!(callee.as_str(), "setattr" | "delattr")
                && let Some(cls) = owner(&unit, n).and_then(|f| f.class.clone())
            {
                unit.hazardous.insert(cls);
            }
            if let Some(args) = field(n, &["arguments"]) {
                let args = children(args);
                let mut keyword_names = BTreeSet::new();
                let duplicate_keyword = args
                    .iter()
                    .filter(|a| a.kind() == "keyword_argument")
                    .any(|a| !keyword_names.insert(ft(*a, &["name"], s)));
                let ambiguous = duplicate_keyword
                    || args.iter().any(|a| {
                        matches!(
                            a.kind(),
                            "list_splat"
                                | "dictionary_splat"
                                | "spread_element"
                                | "variadic_argument"
                        )
                    });
                for (i, &arg) in args.iter().enumerate() {
                    let value = if arg.kind() == "keyword_argument" {
                        field(arg, &["value"]).unwrap_or(arg)
                    } else {
                        arg
                    };
                    if matches!(
                        value.kind(),
                        "identifier"
                            | "attribute"
                            | "selector_expression"
                            | "field_expression"
                            | "member_expression"
                            | "scoped_identifier"
                            | "call_expression"
                            | "closure_expression"
                            | "arrow_function"
                            | "function_expression"
                            | "lambda"
                    ) && let Some(mut d) = draft(&unit, arg, s, "callback_argument")
                    {
                        d.callee = callee.clone();
                        d.call_arguments = args
                            .iter()
                            .map(|a| {
                                if a.kind() == "keyword_argument" {
                                    Some(ft(*a, &["name"], s))
                                } else {
                                    None
                                }
                            })
                            .collect();
                        d.value = text(value, s).into();
                        d.argument = Some(i);
                        if arg.kind() == "keyword_argument" {
                            d.keyword = Some(ft(arg, &["name"], s));
                        }
                        if ambiguous {
                            d.fact.uncertainty =
                                Some("Variadic arguments prevent parameter association.".into());
                            d.argument = None;
                        }
                        unit.drafts.push(d);
                    }
                }
            }
        }
    }
    unit
}
fn receiver_dependent(d: &Draft, f: &Function) -> bool {
    if f.receiver.is_empty() {
        return false;
    }
    let rooted = |value: &str| {
        value == f.receiver
            || value
                .strip_prefix(&f.receiver)
                .is_some_and(|tail| tail.starts_with('.'))
    };
    rooted(&d.receiver) || (d.fact.kind == "callback_argument" && rooted(&d.value))
}
fn shadowed(f: &Function, expression: &str) -> bool {
    let root = expression
        .split(['.', ':', '('])
        .next()
        .unwrap_or(expression);
    f.shadowed.contains(root)
}
fn original_member_write(u: &Unit, cls: Option<&str>, member: &str) -> bool {
    u.drafts.iter().any(|d| {
        d.fact.kind == "receiver_binding"
            && d.member == member
            && u.functions
                .iter()
                .find(|f| f.id == d.fact.owner)
                .is_some_and(|f| f.class.as_deref() == cls)
    })
}
fn normalized_path(path: &str) -> String {
    let mut parts = vec![];
    for p in path.split('/') {
        match p {
            "." | "" => {}
            ".." => {
                parts.pop();
            }
            _ => parts.push(p),
        }
    }
    parts.join("/")
}
fn target_type<'a>(
    u: &Unit,
    value: &str,
    units: &'a [Unit],
    current: Option<&str>,
) -> Option<(&'a Unit, String)> {
    let constructed = value.ends_with("::new");
    let value = clean_type(value);
    let value = value.strip_suffix("::new").unwrap_or(&value);
    let value = if value == "Self" { current? } else { value };
    if u.rebound.contains(value) {
        return None;
    }
    let local: Vec<_> = units
        .iter()
        .filter(|v| {
            v.path == u.path
                || u.path.ends_with(".go")
                    && u.package == v.package
                    && v.path.rsplit_once('/').map(|v| v.0) == u.path.rsplit_once('/').map(|v| v.0)
        })
        .filter(|v| v.types.contains(value))
        .collect();
    if local.len() == 1 {
        if constructed {
            let constructors = methods(local[0], value, "new");
            if constructors.len() != 1
                || !matches!(constructors[0].returns.as_str(), "Self")
                    && constructors[0].returns != value
            {
                return None;
            }
        }
        return Some((local[0], value.into()));
    }
    // A concrete Go result annotation is source type context, never a dispatch claim.
    if u.path.ends_with(".go") {
        let factories: Vec<_> = u
            .functions
            .iter()
            .filter(|f| f.class.is_none() && f.name == value && !f.unsafe_binding)
            .collect();
        if factories.len() == 1 {
            let returned = clean_type(&factories[0].returns);
            if u.types.contains(&returned) && !u.hazardous.contains(&returned) {
                return Some((units.iter().find(|v| v.path == u.path)?, returned));
            }
        }
    }
    let imported = u.imports.get(value)?;
    let (module, name) = imported.rsplit_once(':')?;
    let parent = u.path.rsplit_once('/').map(|v| v.0).unwrap_or("");
    let module = if u.path.ends_with(".py") {
        let dots = module.chars().take_while(|c| *c == '.').count();
        let mut base = parent.to_string();
        for _ in 1..dots {
            base = base.rsplit_once('/').map(|v| v.0).unwrap_or("").into();
        }
        if dots > 0 {
            format!(
                "{base}/{}",
                module.trim_start_matches('.').replace('.', "/")
            )
        } else {
            module.replace('.', "/")
        }
    } else if module.starts_with('.') {
        normalized_path(&format!("{parent}/{module}"))
    } else {
        return None;
    };
    let module = normalized_path(&module);
    let matches: Vec<_> = units
        .iter()
        .filter(|v| {
            let p = v
                .path
                .trim_end_matches(".py")
                .trim_end_matches(".tsx")
                .trim_end_matches(".ts");
            (p == module
                || u.path.ends_with(".py")
                    && !imported.starts_with('.')
                    && p.ends_with(&format!("/{module}")))
                && v.types.contains(name)
        })
        .collect();
    (matches.len() == 1).then(|| (matches[0], name.into()))
}
fn methods<'a>(u: &'a Unit, cls: &str, name: &str) -> Vec<&'a Function> {
    if u.hazardous.contains(cls) || u.inherited.contains(cls) {
        return vec![];
    }
    u.functions
        .iter()
        .filter(|f| f.class.as_deref() == Some(cls) && f.name == name && !f.unsafe_binding)
        .collect()
}
fn callable<'a>(
    u: &'a Unit,
    name: &str,
    current: Option<&str>,
    units: &'a [Unit],
) -> Vec<(&'a Unit, &'a Function)> {
    let direct: Vec<_> = u
        .functions
        .iter()
        .filter(|f| {
            f.class.is_none() && f.name == name && !f.unsafe_binding && !u.rebound.contains(name)
        })
        .map(|f| (u, f))
        .collect();
    if !direct.is_empty() {
        return direct;
    }
    if let Some((unit, cls)) = target_type(u, name, units, current) {
        let constructor = if u.path.ends_with(".py") {
            "__init__"
        } else if u.path.ends_with(".rs") {
            "new"
        } else {
            "constructor"
        };
        // Explicit constructor parameters are source binding context even when method dispatch is inherited.
        if unit.hazardous.contains(&cls) {
            return vec![];
        }
        return unit
            .functions
            .iter()
            .filter(|f| {
                f.class.as_deref() == Some(&cls) && f.name == constructor && !f.unsafe_binding
            })
            .map(|f| (unit, f))
            .collect();
    }
    if let Some((cls, method)) = name.split_once("::") {
        let cls = if cls == "Self" {
            current.unwrap_or(cls)
        } else {
            cls
        };
        return methods(u, cls, method)
            .into_iter()
            .map(|f| (u, f))
            .collect();
    }
    if u.rebound.contains(name) {
        return vec![];
    }
    u.functions
        .iter()
        .filter(|f| f.class.is_none() && f.name == name && !f.unsafe_binding)
        .map(|f| (u, f))
        .collect()
}
fn value_candidates(u: &Unit, value: &str, current: Option<&str>, units: &[Unit]) -> Vec<String> {
    let value = value.strip_suffix(".bind(this)").unwrap_or(value);
    if let Some((receiver, name)) = value.rsplit_once('.') {
        if let Some(cls) = current
            && !u.rebound.contains(receiver)
            && u.functions
                .iter()
                .any(|f| f.class.as_deref() == Some(cls) && f.receiver == receiver)
            && !u.rebound.contains(receiver)
        {
            return methods(u, cls, name).iter().map(|f| f.id.clone()).collect();
        }
        return vec![];
    }
    callable(u, value, current, units)
        .into_iter()
        .map(|(_, f)| f.id.clone())
        .collect()
}
/// Associate explicit source facts only; no candidate is promoted to a call edge.
pub(crate) fn finish(graph: &mut Graph, units: Vec<Unit>) {
    let mut drafts: Vec<(usize, Draft)> = units
        .iter()
        .enumerate()
        .flat_map(|(i, u)| u.drafts.iter().cloned().map(move |d| (i, d)))
        .collect();
    for (i, d) in &mut drafts {
        let u = &units[*i];
        let mut scoped = u
            .functions
            .iter()
            .find(|f| f.id == d.fact.owner)
            .unwrap()
            .clone();
        scoped.shadowed.extend(d.local_shadowed.iter().cloned());
        let f = &scoped;
        d.fact.id = format!(
            "r{}",
            &digest(format!("{}:{}:{}", d.fact.id, d.receiver, d.member))[..20]
        );
        if d.fact.kind == "callback_argument"
            && !f.unsafe_binding
            && !shadowed(f, &d.value)
            && d.value
                .split('.')
                .next()
                .is_none_or(|root| !d.value.contains('.') || root == f.receiver)
        {
            d.fact.candidates = value_candidates(u, &d.value, d.class.as_deref(), &units);
            if let Some((recv, name)) = d
                .value
                .strip_suffix(".bind(this)")
                .unwrap_or(&d.value)
                .rsplit_once('.')
                && recv == f.receiver
                && original_member_write(u, d.class.as_deref(), name)
            {
                d.fact.candidates.clear();
            }
        }
        if d.fact.candidates.len() > 1 {
            d.fact.candidates.clear();
            d.fact.uncertainty = Some("Ambiguous declaration candidates.".into());
        }
        if receiver_dependent(d, f)
            && (f.shadowed.contains(&f.receiver)
                || u.rebound.contains(&f.receiver)
                || d.class
                    .as_ref()
                    .is_some_and(|c| u.hazardous.contains(c) || u.inherited.contains(c)))
        {
            d.fact.candidates.clear();
            d.fact.uncertainty = Some(
                "Receiver binding, inheritance or decorators prevent target association.".into(),
            );
        }
    }
    let original = drafts.clone();
    type MemberKey = (usize, Option<String>, String);
    let mut stores: BTreeMap<MemberKey, Vec<&Draft>> = BTreeMap::new();
    let mut parameter_stores: BTreeMap<(String, String), Vec<&Draft>> = BTreeMap::new();
    let mut invocations: BTreeMap<MemberKey, Vec<&Draft>> = BTreeMap::new();
    let unit_index: BTreeMap<_, _> = units
        .iter()
        .enumerate()
        .map(|(i, u)| (u.path.as_str(), i))
        .collect();
    for (i, d) in &original {
        let key = (*i, d.class.clone(), d.member.clone());
        if d.fact.kind == "receiver_binding" {
            stores.entry(key).or_default().push(d);
            if d.class.is_some() {
                parameter_stores
                    .entry((d.fact.owner.clone(), d.value.clone()))
                    .or_default()
                    .push(d);
            }
        } else if d.fact.kind == "receiver_member"
            && d.invoked
            && units[*i]
                .functions
                .iter()
                .find(|f| f.id == d.fact.owner)
                .is_some_and(|f| {
                    d.receiver == f.receiver
                        && !f.shadowed.contains(&f.receiver)
                        && !d.local_shadowed.contains(&f.receiver)
                })
        {
            invocations.entry(key).or_default().push(d);
        }
    }
    for (i, d) in &mut drafts {
        let u = &units[*i];
        let mut scoped = u
            .functions
            .iter()
            .find(|f| f.id == d.fact.owner)
            .unwrap()
            .clone();
        scoped.shadowed.extend(d.local_shadowed.iter().cloned());
        let f = &scoped;
        if d.fact.kind == "callback_argument" {
            let targets = if f.unsafe_binding || shadowed(f, &d.callee) {
                vec![]
            } else {
                callable(u, &d.callee, d.class.as_deref(), &units)
            };
            if targets.len() == 1 && d.argument.is_some() {
                let (tu, tf) = targets[0];
                let mut bound = BTreeSet::new();
                let mut keyword_seen = false;
                let valid = d.call_arguments.iter().enumerate().all(|(index, key)| {
                    let param = if let Some(key) = key {
                        keyword_seen = true;
                        tf.params.iter().find(|p| *p == key)
                    } else if keyword_seen {
                        None
                    } else {
                        tf.params.get(index)
                    };
                    param.is_some_and(|p| bound.insert(p))
                });
                if !valid {
                    d.fact.uncertainty=Some("Ambiguous or duplicate argument-to-parameter binding; handoff not associated.".into());
                    continue;
                }
                let parameter = if let Some(keyword) = &d.keyword {
                    tf.params.iter().find(|p| *p == keyword)
                } else {
                    d.argument.and_then(|i| tf.params.get(i))
                };
                if let Some(parameter) = parameter {
                    for store in parameter_stores
                        .get(&(tf.id.clone(), parameter.clone()))
                        .into_iter()
                        .flatten()
                    {
                        if tf.mutated.contains(parameter) {
                            continue;
                        }
                        let store_key = (
                            unit_index[tu.path.as_str()],
                            store.class.clone(),
                            store.member.clone(),
                        );
                        if stores
                            .get(&store_key)
                            .is_none_or(|bindings| bindings.len() != 1)
                        {
                            continue;
                        }
                        d.fact.supports.push(store.fact.id.clone());
                        let key = (
                            unit_index[tu.path.as_str()],
                            store.class.clone(),
                            store.member.clone(),
                        );
                        for invoke in invocations.get(&key).into_iter().flatten() {
                            d.fact.supports.push(invoke.fact.id.clone());
                        }
                    }
                }
            }
        }
        if d.fact.kind != "receiver_member" {
            continue;
        }
        let mut cls = None;
        if d.receiver == f.receiver
            && !f.shadowed.contains(&f.receiver)
            && !u.rebound.contains(&f.receiver)
        {
            cls = d.class.as_ref().map(|c| (u, c.clone()));
        } else if let Some((root, field)) = d.receiver.rsplit_once('.')
            && root == f.receiver
            && !f.shadowed.contains(root)
            && !u.rebound.contains(root)
        {
            let bindings = stores
                .get(&(*i, d.class.clone(), field.into()))
                .cloned()
                .unwrap_or_default();
            if bindings.len() == 1 {
                let store = bindings[0];
                let sf = u
                    .functions
                    .iter()
                    .find(|f| f.id == store.fact.owner)
                    .unwrap();
                if (!sf.unsafe_binding || sf.name == "<fields>") && !shadowed(sf, &store.callee) {
                    cls = target_type(u, &store.callee, &units, d.class.as_deref());
                }
                d.fact.supports.push(store.fact.id.clone());
            } else if !bindings.is_empty() {
                d.fact
                    .supports
                    .extend(bindings.iter().map(|b| b.fact.id.clone()));
                d.fact.uncertainty = Some(
                    "Conflicting receiver-field assignments prevent target association.".into(),
                );
            }
        }
        if let Some((tu, typ)) = cls {
            let matches = methods(tu, &typ, &d.member);
            let key = (
                unit_index[tu.path.as_str()],
                Some(typ.clone()),
                d.member.clone(),
            );
            let bindings = stores.get(&key).cloned().unwrap_or_default();
            if matches.len() == 1
                && bindings.is_empty()
                && !original_member_write(u, d.class.as_deref(), &d.member)
            {
                d.fact.candidates.push(matches[0].id.clone());
            }
            let callback_store = bindings.iter().any(|b| {
                tu.functions
                    .iter()
                    .find(|f| f.id == b.fact.owner)
                    .is_some_and(|f| f.params.contains(&b.value))
            });
            if d.invoked && callback_store {
                d.fact.candidates.clear();
                d.fact.kind = "callback_invocation".into();
                d.fact
                    .supports
                    .extend(bindings.iter().map(|b| b.fact.id.clone()));
                if bindings.len() > 1 {
                    d.fact.uncertainty = Some(
                        "Multiple callback-field writes; invocation target is unknown.".into(),
                    );
                }
            }
        }
        if receiver_dependent(d, f)
            && (d
                .class
                .as_ref()
                .is_some_and(|cls| u.hazardous.contains(cls) || u.inherited.contains(cls))
                || f.shadowed.contains(&f.receiver))
        {
            d.fact.candidates.clear();
            d.fact.uncertainty=Some("Receiver binding, inheritance or mutation prevents target association; supporting source facts remain available.".into());
        }
        if d.fact.candidates.len() > 1 {
            d.fact.candidates.clear();
            d.fact.uncertainty = Some("Ambiguous declaration candidates.".into());
        }
    }
    let mut argument_links: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (_, d) in &drafts {
        if d.fact.kind == "callback_argument" {
            for support in &d.fact.supports {
                argument_links
                    .entry(support.clone())
                    .or_default()
                    .push(d.fact.id.clone());
            }
        }
    }
    let invocation_ids: BTreeSet<_> = original
        .iter()
        .filter(|(_, d)| d.invoked)
        .map(|(_, d)| d.fact.id.as_str())
        .collect();
    let mut facts = vec![];
    for (_, mut d) in drafts {
        if d.fact.kind == "callback_argument"
            && d.fact.candidates.is_empty()
            && !d
                .fact
                .supports
                .iter()
                .any(|id| invocation_ids.contains(id.as_str()))
        {
            continue;
        }
        if d.fact.kind == "receiver_binding" {
            d.fact
                .supports
                .extend(argument_links.remove(&d.fact.id).unwrap_or_default());
        }
        d.fact.candidates.sort();
        d.fact.candidates.dedup();
        d.fact.supports.sort();
        d.fact.supports.dedup();
        facts.push(d.fact);
    }
    let ids: BTreeSet<_> = facts.iter().map(|f| f.id.clone()).collect();
    for f in &mut facts {
        f.supports.retain(|id| ids.contains(id));
    }
    facts.sort_by(|a, b| a.id.cmp(&b.id));
    facts.dedup_by(|a, b| a.id == b.id);
    graph.references = facts;
}
