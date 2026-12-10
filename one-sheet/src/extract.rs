//! Source-only syntax analysis. Targets are claims only after unique declaration matching.
use crate::model::{Edge, Graph, Source, digest};
use std::collections::{BTreeMap, BTreeSet};
use tree_sitter::{Node, Parser, Tree};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Lang {
    Python,
    Go,
    Rust,
}
impl Lang {
    fn name(self) -> &'static str {
        match self {
            Self::Python => "Python",
            Self::Go => "Go",
            Self::Rust => "Rust",
        }
    }
    fn prefix(self) -> &'static str {
        match self {
            Self::Python => "python",
            Self::Go => "go",
            Self::Rust => "rust",
        }
    }
}
fn children(n: Node<'_>) -> Vec<Node<'_>> {
    let mut c = n.walk();
    n.named_children(&mut c).collect()
}
fn walk(n: Node<'_>) -> Vec<Node<'_>> {
    let mut out = Vec::new();
    let mut pending = vec![n];
    while let Some(n) = pending.pop() {
        out.push(n);
        pending.extend(children(n).into_iter().rev());
    }
    out
}
fn txt<'a>(n: Node<'_>, s: &'a str) -> &'a str {
    &s[n.byte_range()]
}
fn field<'a>(n: Node<'a>, key: &str) -> Option<Node<'a>> {
    n.child_by_field_name(key)
}
fn field_text<'a>(n: Node<'_>, key: &str, s: &'a str) -> &'a str {
    field(n, key).map(|v| txt(v, s)).unwrap_or("")
}
fn function(n: Node<'_>) -> bool {
    matches!(
        n.kind(),
        "function_definition" | "function_declaration" | "method_declaration" | "function_item"
    )
}
fn comment(n: Node<'_>) -> bool {
    matches!(n.kind(), "comment" | "line_comment" | "block_comment")
}
fn docstring(n: Node<'_>, s: &str) -> bool {
    if n.kind() != "expression_statement" {
        return false;
    }
    let Some(value) = children(n).first().copied() else {
        return false;
    };
    if !matches!(value.kind(), "string" | "concatenated_string") {
        return false;
    }
    // Interpolated and bytes literals are executable/non-text expressions, never docstrings.
    if walk(value).into_iter().any(|part| {
        part.kind() == "interpolation"
            || (part.kind() == "string_start"
                && txt(part, s)
                    .chars()
                    .take_while(|c| !matches!(c, '\'' | '"'))
                    .any(|c| !matches!(c, 'r' | 'R' | 'u' | 'U')))
    }) {
        return false;
    }
    let Some(parent) = n.parent() else {
        return false;
    };
    let eligible_owner = parent.kind() == "module"
        || (parent.kind() == "block"
            && parent.parent().is_some_and(|owner| {
                matches!(owner.kind(), "function_definition" | "class_definition")
            }));
    eligible_owner
        && children(parent)
            .iter()
            .find(|v| !comment(**v))
            .is_some_and(|v| v.id() == n.id())
}
fn normalized(n: Node<'_>, s: &str, lang: Lang, setup: bool) -> String {
    let mut result = String::new();
    let mut pending = vec![(n, false)];
    while let Some((n, closing)) = pending.pop() {
        if closing {
            result.push('}');
            continue;
        }
        if comment(n)
            || (lang == Lang::Python && docstring(n, s))
            || (setup && (function(n) || n.kind() == "class_definition"))
            || (lang == Lang::Go && n.kind() == ";")
        {
            continue;
        }
        // Parenthesized Python expressions are semantically transparent.
        if n.child_count() == 0 {
            result.push_str(n.kind());
            result.push(':');
            result.push_str(txt(n, s));
            result.push('\0');
        } else {
            if !(lang == Lang::Python && n.kind() == "parenthesized_expression") {
                result.push_str(n.kind());
                result.push('{');
                pending.push((n, true));
            }
            let mut c = n.walk();
            let cs: Vec<_> = n.children(&mut c).collect();
            pending.extend(
                cs.into_iter()
                    .rev()
                    .filter(|v| {
                        !(lang == Lang::Python
                            && matches!(v.kind(), "(" | ")")
                            && n.kind() == "parenthesized_expression")
                    })
                    .map(|n| (n, false)),
            );
        }
    }
    result
}
fn source(path: &str, n: Node<'_>) -> Source {
    Source {
        path: path.into(),
        line: n.start_position().row + 1,
        end_line: (n.end_position().row + usize::from(n.end_position().column > 0))
            .max(n.start_position().row + 1),
    }
}
fn names(n: Node<'_>, s: &str) -> BTreeSet<String> {
    walk(n)
        .into_iter()
        .filter(|n| matches!(n.kind(), "identifier" | "type_identifier"))
        .map(|n| txt(n, s).into())
        .collect()
}
fn add_names(out: &mut BTreeSet<String>, n: Option<Node<'_>>, s: &str) {
    if let Some(n) = n {
        out.extend(names(n, s));
    }
}
fn named_field_names(n: Node<'_>, key: &str, s: &str) -> BTreeSet<String> {
    let mut c = n.walk();
    n.children_by_field_name(key, &mut c)
        .map(|n| txt(n, s).into())
        .collect()
}
fn module_name(path: &str) -> String {
    path.trim_end_matches(".py")
        .trim_end_matches("/__init__")
        .replace('/', ".")
}
fn namespace(path: &str, root: Node<'_>, s: &str, lang: Lang) -> String {
    match lang {
        Lang::Python => format!("python:{}", module_name(path)),
        Lang::Go => {
            let package = children(root)
                .into_iter()
                .find(|n| n.kind() == "package_clause")
                .and_then(|n| children(n).first().copied())
                .map(|n| txt(n, s))
                .unwrap_or("");
            format!(
                "go-package:{}:{package}",
                path.rsplit_once('/').map(|v| v.0).unwrap_or(".")
            )
        }
        Lang::Rust => format!("rust-file:{path}"),
    }
}

/// Parse supported files atomically; invalid or excessively nested files remain explicit omissions.
pub fn extract(files: &BTreeMap<String, String>) -> Graph {
    let mut graph = Graph::default();
    let mut parsed: Vec<(&str, &str, Lang, Tree)> = Vec::new();
    for (path, s) in files {
        let lang = if path.ends_with(".py") {
            Lang::Python
        } else if path.ends_with(".go") {
            Lang::Go
        } else if path.ends_with(".rs") {
            Lang::Rust
        } else {
            continue;
        };
        graph.source_hashes.insert(path.clone(), digest(s));
        if s.len() > 2_000_000 {
            graph.omitted_paths.insert(path.clone());
            graph.warn(path, 1, "File omitted: analysis size limit exceeded.");
            continue;
        }
        let mut parser = Parser::new();
        let language = match lang {
            Lang::Python => tree_sitter_python::LANGUAGE.into(),
            Lang::Go => tree_sitter_go::LANGUAGE.into(),
            Lang::Rust => tree_sitter_rust::LANGUAGE.into(),
        };
        if parser.set_language(&language).is_err() {
            graph.omitted_paths.insert(path.clone());
            graph.warn(path, 1, "File omitted: parser initialization failed.");
            continue;
        }
        let Some(tree) = parser.parse(s, None) else {
            graph.omitted_paths.insert(path.clone());
            graph.warn(path, 1, "File omitted: parser did not produce a tree.");
            continue;
        };
        if tree.root_node().has_error() {
            graph.omitted_paths.insert(path.clone());
            graph.warn(
                path,
                1,
                format!(
                    "{} syntax error: file omitted, no partial call graph inferred.",
                    lang.name()
                ),
            );
            continue;
        }
        let mut pending = vec![(tree.root_node(), 0usize)];
        let mut too_deep = false;
        while let Some((n, depth)) = pending.pop() {
            if depth > 256 {
                too_deep = true;
                break;
            }
            pending.extend(children(n).into_iter().map(|v| (v, depth + 1)));
        }
        if too_deep {
            graph.omitted_paths.insert(path.clone());
            graph.warn(
                path,
                1,
                "File omitted: analysis nesting depth limit exceeded.",
            );
            continue;
        }
        parsed.push((path, s, lang, tree));
    }
    let mut package_bindings: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for (path, s, lang, tree) in &parsed {
        if *lang == Lang::Go {
            let ns = namespace(path, tree.root_node(), s, *lang);
            let set = package_bindings.entry(ns).or_default();
            for n in walk(tree.root_node()) {
                if matches!(
                    n.kind(),
                    "var_spec" | "const_spec" | "type_spec" | "type_alias"
                ) && !ancestors_function(n)
                {
                    set.extend(named_field_names(n, "name", s));
                }
            }
        }
    }
    for (path, s, lang, tree) in &parsed {
        let root = tree.root_node();
        let ns = namespace(path, root, s, *lang);
        let mut extractor = Extractor {
            graph: &mut graph,
            path,
            s,
            lang: *lang,
            ns: ns.clone(),
            imports: BTreeMap::new(),
            wildcard_import: false,
            http: crate::http::Bindings::new(root, s, path),
            globals: package_bindings.get(&ns).cloned().unwrap_or_default(),
        };
        extractor.prepare(root);
        let owner = if *lang == Lang::Python {
            ns
        } else {
            format!("{}:{path}", lang.prefix())
        };
        let module = extractor.add(
            root,
            "module",
            path,
            &Context {
                owner: owner.clone(),
                ..Default::default()
            },
            true,
        );
        let ctx = Context {
            owner,
            parent: Some(module),
            ..Default::default()
        };
        extractor.visit(root, ctx);
    }
    let mut reference_units: Vec<_> = parsed
        .iter()
        .map(|(path, source, _, tree)| {
            crate::references::collect(path, source, tree.root_node(), &graph)
        })
        .collect();
    reference_units.extend(crate::typescript::extract(files, &mut graph));
    crate::references::finish(&mut graph, reference_units);
    let mut symbols: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for n in &graph.nodes {
        if let Some(s) = &n.symbol {
            symbols.entry(s.clone()).or_default().push(n.id.clone());
        }
    }
    let mut warnings = Vec::new();
    for n in &mut graph.nodes {
        if !matches!(n.kind.as_str(), "call" | "jsx-reference")
            || n.resolution.as_deref() == Some("intrinsic")
        {
            continue;
        }
        let matched = n
            .target
            .as_ref()
            .and_then(|s| symbols.get(s))
            .filter(|ids| ids.len() == 1)
            .and_then(|ids| ids.first());
        if let Some(id) = matched {
            n.resolution = Some("static-reference".into());
            graph.edges.push(Edge {
                source: n.id.clone(),
                target: id.clone(),
                kind: n.kind.clone(),
                label: if n.kind == "jsx-reference" {
                    "references component"
                } else {
                    "calls"
                }
                .into(),
                evidence: n.source.clone(),
            });
        } else {
            n.target = None;
            n.resolution = Some("unresolved".into());
            warnings.push((
                n.source.clone(),
                format!(
                    "{} target unresolved: {}",
                    if n.kind == "jsx-reference" {
                        "JSX component"
                    } else {
                        "Call"
                    },
                    n.label
                ),
            ));
        }
    }
    for (s, msg) in warnings {
        graph.warn(&s.path, s.line, msg);
    }
    graph
}
fn ancestors_function(mut n: Node<'_>) -> bool {
    while let Some(p) = n.parent() {
        if function(p) {
            return true;
        }
        n = p;
    }
    false
}
/// Function-local Python bindings beyond ordinary assignments. Comprehension targets
/// stay local to their comprehension; named expressions bind the enclosing function.
pub(crate) fn python_non_assignment_bindings(root: Node<'_>, source: &str) -> BTreeSet<String> {
    fn pattern(n: Node<'_>, source: &str, result: &mut BTreeSet<String>) {
        match n.kind() {
            "identifier" => {
                result.insert(txt(n, source).into());
            }
            "attribute" | "subscript" | "string" | "dotted_name" => {}
            _ => {
                for child in children(n) {
                    pattern(child, source, result);
                }
            }
        }
    }
    let mut result = BTreeSet::new();
    let mut pending = vec![(root, false)];
    while let Some((n, comprehension)) = pending.pop() {
        if function(n) || n.kind() == "class_definition" {
            let name = field_text(n, "name", source);
            if !name.is_empty() {
                result.insert(name.into());
            }
            continue;
        }
        if n.kind() == "lambda" {
            continue;
        }
        let comprehension = comprehension
            || matches!(
                n.kind(),
                "list_comprehension"
                    | "set_comprehension"
                    | "dictionary_comprehension"
                    | "generator_expression"
            );
        match n.kind() {
            "named_expression" => {
                if let Some(name) = field(n, "name") {
                    pattern(name, source, &mut result);
                }
            }
            "for_statement" | "for_in_clause" if !comprehension => {
                if let Some(left) = field(n, "left") {
                    pattern(left, source, &mut result);
                }
            }
            "as_pattern" if !comprehension => {
                if let Some(alias) = field(n, "alias") {
                    pattern(alias, source, &mut result);
                }
            }
            "splat_pattern" if !comprehension => pattern(n, source, &mut result),
            "case_pattern" if !comprehension => {
                result.extend(
                    walk(n)
                        .into_iter()
                        .filter(|v| v.kind() == "dotted_name" && children(*v).len() == 1)
                        .map(|v| txt(v, source).into()),
                );
            }
            "import_statement" | "import_from_statement" => {
                let module = field(n, "module_name").map(|v| v.id());
                for child in children(n) {
                    if Some(child.id()) == module {
                        continue;
                    }
                    if child.kind() == "aliased_import" {
                        let alias = field_text(child, "alias", source);
                        if !alias.is_empty() {
                            result.insert(alias.into());
                        }
                    } else if child.kind() == "dotted_name" {
                        result.insert(txt(child, source).split('.').next().unwrap().into());
                    }
                }
            }
            _ => {}
        }
        pending.extend(children(n).into_iter().map(|v| (v, comprehension)));
    }
    result
}

#[derive(Clone, Default)]
struct Context {
    owner: String,
    parent: Option<String>,
    scope: Vec<String>,
    implementation: Option<String>,
    shadows: BTreeSet<String>,
    in_function: bool,
    in_class: bool,
}
struct Extractor<'a> {
    http: crate::http::Bindings,
    graph: &'a mut Graph,
    path: &'a str,
    s: &'a str,
    lang: Lang,
    ns: String,
    imports: BTreeMap<String, String>,
    wildcard_import: bool,
    globals: BTreeSet<String>,
}
impl Extractor<'_> {
    fn add(&mut self, n: Node<'_>, kind: &str, label: &str, c: &Context, setup: bool) -> String {
        self.graph.node(
            kind,
            label,
            &c.owner,
            source(self.path, n),
            digest(normalized(n, self.s, self.lang, setup)),
            c.parent.clone(),
        )
    }
    fn warn(&mut self, n: Node<'_>, msg: impl Into<String>) {
        self.graph.warn(self.path, n.start_position().row + 1, msg);
    }
    fn prepare(&mut self, root: Node<'_>) {
        if self.lang == Lang::Go {
            self.warn(root,"Go analysis limits: build tags, type dispatch, package aliases and external imports are not resolved.");
            for n in walk(root) {
                if n.kind() == "import_spec" {
                    let explicit = field_text(n, "name", self.s);
                    let path = field_text(n, "path", self.s).trim_matches(['"', '`']);
                    let name = if explicit.is_empty() {
                        path.rsplit('/').next().unwrap_or(path)
                    } else {
                        explicit
                    };
                    self.globals.insert(name.into());
                }
            }
        }
        if self.lang == Lang::Rust {
            self.warn(root,"Rust analysis limits: cross-file/crate imports, types/traits, cfg selection, macro expansion and async scheduling are not resolved.");
        }
        if self.lang != Lang::Python {
            return;
        }
        for n in walk(root) {
            if n.kind() == "wildcard_import" && !ancestors_function(n) {
                self.wildcard_import = true;
                self.warn(
                    n,
                    "Wildcard import may rebind module names: module call targets left unresolved.",
                );
            }
        }
        for n in children(root) {
            if matches!(n.kind(), "import_statement" | "import_from_statement") {
                self.python_import(n);
            } else if !function(n) && n.kind() != "class_definition" {
                self.globals.extend(self.bindings(n));
            }
        }
        // Duplicate declarations/import aliases are ambiguous regardless of source order.
        for n in children(root) {
            if function(n) || n.kind() == "class_definition" {
                let name = field_text(n, "name", self.s);
                if self.imports.contains_key(name) {
                    self.globals.insert(name.into());
                }
            }
        }
        for n in walk(root) {
            if n.kind() == "global_statement" {
                self.globals.extend(names(n, self.s));
            }
        }
    }
    fn python_import(&mut self, n: Node<'_>) {
        let mut add = |name: String, target: String| {
            if self.imports.insert(name.clone(), target).is_some() {
                self.globals.insert(name);
            }
        };
        if n.kind() == "import_statement" {
            for child in children(n) {
                if child.kind() == "aliased_import" {
                    add(
                        field_text(child, "alias", self.s).into(),
                        field_text(child, "name", self.s).into(),
                    );
                } else if child.kind() == "dotted_name" {
                    let value = txt(child, self.s);
                    let first = value.split('.').next().unwrap_or(value);
                    add(first.into(), first.into());
                }
            }
        } else {
            let raw = field_text(n, "module_name", self.s);
            let dots = raw.chars().take_while(|c| *c == '.').count();
            let module = module_name(self.path);
            let mut package: Vec<_> = module.split('.').collect();
            if !self.path.ends_with("/__init__.py") {
                package.pop();
            }
            let prefix = if dots > 0 {
                package.truncate(package.len().saturating_sub(dots - 1));
                package.join(".")
            } else {
                String::new()
            };
            let module = [prefix.as_str(), raw.trim_start_matches('.')]
                .into_iter()
                .filter(|v| !v.is_empty())
                .collect::<Vec<_>>()
                .join(".");
            for child in children(n) {
                if Some(child.id()) == field(n, "module_name").map(|v| v.id()) {
                    continue;
                }
                match child.kind() {
                    "dotted_name" => {
                        let name = txt(child, self.s);
                        add(name.into(), format!("{module}.{name}"));
                    }
                    "aliased_import" => {
                        add(
                            field_text(child, "alias", self.s).into(),
                            format!("{module}.{}", field_text(child, "name", self.s)),
                        );
                    }
                    _ => {}
                }
            }
        }
    }
    fn bindings(&self, root: Node<'_>) -> BTreeSet<String> {
        let mut result = if self.lang == Lang::Python {
            python_non_assignment_bindings(root, self.s)
        } else {
            BTreeSet::new()
        };
        let mut pending = vec![root];
        while let Some(n) = pending.pop() {
            if function(n) || matches!(n.kind(), "class_definition" | "mod_item") {
                let name = field_text(n, "name", self.s);
                if !name.is_empty() {
                    result.insert(name.into());
                }
                continue;
            }
            match self.lang {
                Lang::Python => match n.kind() {
                    // Call resolution also invalidates roots mutated through field targets.
                    "assignment" | "augmented_assignment" | "for_statement" | "for_in_clause" => {
                        add_names(&mut result, field(n, "left"), self.s)
                    }
                    "as_pattern" => add_names(&mut result, field(n, "alias"), self.s),
                    "splat_pattern" => add_names(&mut result, Some(n), self.s),
                    "list_comprehension"
                    | "set_comprehension"
                    | "dictionary_comprehension"
                    | "generator_expression"
                    | "lambda" => continue,
                    _ => {}
                },
                Lang::Go => match n.kind() {
                    "short_var_declaration" | "range_clause" | "receive_statement" => {
                        add_names(&mut result, field(n, "left"), self.s)
                    }
                    "type_switch_statement" => add_names(&mut result, field(n, "alias"), self.s),
                    "var_spec" | "const_spec" | "type_spec" | "type_alias" => {
                        result.extend(named_field_names(n, "name", self.s))
                    }
                    _ => {}
                },
                Lang::Rust => match n.kind() {
                    "let_declaration" | "parameter" | "for_expression" | "match_arm"
                    | "let_condition" => add_names(&mut result, field(n, "pattern"), self.s),
                    "const_item"
                    | "static_item"
                    | "struct_item"
                    | "enum_item"
                    | "type_item"
                    | "extern_crate_declaration" => {
                        result.insert(field_text(n, "name", self.s).into());
                        result.insert(field_text(n, "alias", self.s).into());
                    }
                    "use_declaration" => {
                        result.extend(names(n, self.s));
                    }
                    _ => {}
                },
            }
            pending.extend(children(n));
        }
        result
    }
    fn declaration(&mut self, n: Node<'_>, mut c: Context) {
        if c.in_function && self.lang != Lang::Python {
            self.warn(n, "Nested function omitted: local item scope not resolved.");
            return;
        }
        let name = field_text(n, "name", self.s);
        let Some(body) = field(n, "body") else {
            self.warn(n, "Declaration has no body: executable flow unavailable.");
            return;
        };
        let mut qualified = c.scope.clone();
        if let Some(implementation) = &c.implementation {
            qualified.push(implementation.clone());
        }
        if self.lang == Lang::Go
            && let Some(receiver) = field(n, "receiver")
        {
            let receiver_type = walk(receiver)
                .into_iter()
                .find(|v| v.kind() == "type_identifier")
                .map(|v| txt(v, self.s))
                .unwrap_or("receiver");
            qualified.push(receiver_type.into());
        }
        qualified.push(name.into());
        let label = qualified.join(if self.lang == Lang::Python || self.lang == Lang::Go {
            "."
        } else {
            "::"
        });
        let symbol = match self.lang {
            Lang::Python if !c.in_class && !self.wildcard_import => {
                Some(format!("{}.{label}", self.ns))
            }
            Lang::Go if field(n, "receiver").is_none() => Some(format!("{}:{name}", self.ns)),
            Lang::Rust
                if !c
                    .implementation
                    .as_ref()
                    .is_some_and(|v| v.contains(" for ")) =>
            {
                Some(format!("{}::{label}", self.ns))
            }
            _ => None,
        };
        c.owner = if self.lang == Lang::Python {
            format!("{}.{label}", self.ns)
        } else {
            format!("{}:{}::{label}", self.lang.prefix(), self.path)
        };
        c.parent = None;
        let id = self.add(n, "function", &label, &c, false);
        self.graph.nodes.last_mut().unwrap().symbol = symbol;
        c.parent = Some(id);
        c.in_function = true;
        if let Some(params) = field(n, "parameters") {
            c.shadows.extend(names(params, self.s));
        }
        add_names(&mut c.shadows, field(n, "receiver"), self.s);
        add_names(&mut c.shadows, field(n, "type_parameters"), self.s);
        if self.lang == Lang::Go
            && let Some(result) = field(n, "result").filter(|v| v.kind() == "parameter_list")
        {
            for declaration in children(result) {
                c.shadows
                    .extend(named_field_names(declaration, "name", self.s));
            }
        }
        c.shadows.extend(self.bindings(body));
        if self.lang == Lang::Python {
            c.scope.push(name.into());
        }
        if txt(n, self.s).starts_with("async ") {
            self.warn(n, "Async scheduling is not modeled.");
        }
        self.visit(body, c);
    }
    fn target(&self, n: Node<'_>, c: &Context) -> Option<String> {
        let name = txt(n, self.s).replace(' ', "");
        let first = name.split(['.', '：']).next().unwrap_or(&name);
        let shadowed = |v: &str| c.shadows.contains(v) || self.globals.contains(v);
        match self.lang {
            Lang::Python => {
                if self.wildcard_import {
                    return None;
                }
                if !matches!(n.kind(), "identifier" | "attribute") {
                    return None;
                }
                let first = name.split('.').next()?;
                if shadowed(first) {
                    return None;
                }
                if let Some(import) = self.imports.get(first) {
                    Some(format!("python:{import}{}", &name[first.len()..]))
                } else if n.kind() == "identifier" {
                    Some(format!("{}.{name}", self.ns))
                } else {
                    None
                }
            }
            Lang::Go => {
                if n.kind() == "identifier" && !shadowed(first) {
                    Some(format!("{}:{name}", self.ns))
                } else {
                    None
                }
            }
            Lang::Rust => {
                if !matches!(n.kind(), "identifier" | "scoped_identifier") || name.contains('<') {
                    return None;
                }
                let mut parts: Vec<String> = name.split("::").map(str::to_string).collect();
                if parts.first().is_some_and(|v| shadowed(v)) {
                    return None;
                }
                let mut scope = c.scope.clone();
                match parts.first().map(String::as_str) {
                    Some("Self") => {
                        let implementation = c.implementation.as_ref()?;
                        if implementation.contains(" for ") {
                            return None;
                        }
                        parts.remove(0);
                        scope.push(implementation.clone());
                    }
                    Some("self") => {
                        parts.remove(0);
                    }
                    Some("super") => {
                        scope.pop()?;
                        parts.remove(0);
                    }
                    Some("crate") => {
                        scope.clear();
                        parts.remove(0);
                    }
                    _ => {}
                }
                scope.extend(parts);
                Some(format!("{}::{}", self.ns, scope.join("::")))
            }
        }
    }
    fn visit(&mut self, root: Node<'_>, ctx: Context) {
        let mut pending = vec![(root, ctx)];
        while let Some((n, mut c)) = pending.pop() {
            let k = n.kind();
            if comment(n) || (self.lang == Lang::Python && docstring(n, self.s)) {
                continue;
            }
            if function(n) {
                self.declaration(n, c);
                continue;
            }
            if k == "class_definition" {
                self.warn(n, "Class dispatch and inheritance are not modeled.");
                c.in_class = true;
                c.scope.push(field_text(n, "name", self.s).into());
            }
            if k == "decorated_definition" {
                self.warn(n, "Decorator effects are not modeled.");
            }
            if k == "mod_item" {
                if c.in_function {
                    self.warn(
                        n,
                        "Local Rust module omitted: local item scope not resolved.",
                    );
                    continue;
                }
                if let Some(body) = field(n, "body") {
                    c.scope.push(field_text(n, "name", self.s).into());
                    pending.push((body, c));
                } else {
                    self.warn(n, "External Rust module: cross-file references unresolved.");
                }
                continue;
            }
            if k == "impl_item" {
                let implementation = field_text(n, "type", self.s);
                let trait_name = field_text(n, "trait", self.s);
                c.implementation = Some(if trait_name.is_empty() {
                    implementation.into()
                } else {
                    format!("{trait_name} for {implementation}")
                });
                if let Some(body) = field(n, "body") {
                    pending.push((body, c));
                }
                continue;
            }
            if matches!(k, "trait_item" | "function_signature_item") {
                self.warn(n, "Rust trait declaration: dispatch not modeled.");
                continue;
            }
            if matches!(k, "func_literal" | "closure_expression" | "lambda") {
                self.add(
                    n,
                    "unsupported",
                    "closure: execution target unresolved",
                    &c,
                    false,
                );
                self.warn(
                    n,
                    "Closure body omitted: invocation/scheduling not resolved.",
                );
                continue;
            }
            if self.lang == Lang::Python
                && matches!(
                    k,
                    "list_comprehension"
                        | "set_comprehension"
                        | "dictionary_comprehension"
                        | "generator_expression"
                )
            {
                let clauses: Vec<_> = children(n)
                    .into_iter()
                    .filter(|v| v.kind() == "for_in_clause")
                    .collect();
                let first_iter = clauses.first().and_then(|v| field(*v, "right"));
                let mut inner = c.clone();
                for clause in &clauses {
                    add_names(&mut inner.shadows, field(*clause, "left"), self.s);
                }
                let loop_id = self.add(n, "loop", "comprehension", &inner, false);
                inner.parent = Some(loop_id);
                if k == "generator_expression" {
                    self.warn(n, "Generator evaluation timing is not modeled.");
                }
                // Visit the outer iterable with the enclosing bindings, all other parts with all comprehension bindings.
                for child in children(n).into_iter().rev() {
                    if child.kind() == "for_in_clause" {
                        for part in children(child).into_iter().rev() {
                            if first_iter.is_some_and(|v| v.id() == part.id()) {
                                pending.push((part, c.clone()));
                            } else {
                                pending.push((part, inner.clone()));
                            }
                        }
                    } else {
                        pending.push((child, inner.clone()));
                    }
                }
                continue;
            }
            if matches!(k, "call" | "call_expression") {
                if let Some(f) = field(n, "function") {
                    let label = txt(f, self.s);
                    let target = self.target(f, &c);
                    self.add(n, "call", label, &c, false);
                    let call = self.graph.nodes.last_mut().unwrap();
                    call.http = self.http.detect(n, self.s);
                    call.target = target;
                    call.resolution = Some("candidate".into());
                }
            } else if matches!(
                k,
                "if_statement" | "if_expression" | "conditional_expression"
            ) {
                let cond = field(n, "condition");
                let label = cond
                    .map(|v| txt(v, self.s))
                    .unwrap_or("conditional expression");
                let id = self.add(n, "condition", label, &c, false);
                c.parent = Some(id.clone());
                if k != "conditional_expression" {
                    for (key, label) in [("consequence", "true"), ("alternative", "false")] {
                        if let Some(child) = field(n, key) {
                            let branch = self.add(child, "branch", label, &c, false);
                            self.graph.edges.push(Edge {
                                source: id.clone(),
                                target: branch.clone(),
                                kind: "branch".into(),
                                label: label.into(),
                                evidence: source(self.path, child),
                            });
                            let mut branch_ctx = c.clone();
                            branch_ctx.parent = Some(branch);
                            pending.push((child, branch_ctx));
                        }
                    }
                    for child in children(n).into_iter().rev() {
                        if ![field(n, "consequence"), field(n, "alternative")]
                            .iter()
                            .flatten()
                            .any(|v| v.id() == child.id())
                        {
                            pending.push((child, c.clone()));
                        }
                    }
                    continue;
                }
            } else if matches!(
                k,
                "for_statement"
                    | "while_statement"
                    | "for_expression"
                    | "while_expression"
                    | "loop_expression"
                    | "for_in_clause"
            ) {
                let label = txt(n, self.s).lines().next().unwrap_or(k);
                let id = self.add(n, "loop", label, &c, false);
                c.parent = Some(id);
            } else if matches!(
                k,
                "return_statement"
                    | "return_expression"
                    | "break_expression"
                    | "continue_expression"
                    | "raise_statement"
            ) {
                let kind = if k == "raise_statement" {
                    "raise"
                } else {
                    "return"
                };
                let id = self.add(n, kind, txt(n, self.s), &c, false);
                c.parent = Some(id);
            } else if matches!(
                k,
                "expression_switch_statement"
                    | "type_switch_statement"
                    | "select_statement"
                    | "match_expression"
            ) {
                let id = self.add(n, "condition", k, &c, false);
                c.parent = Some(id);
            } else if matches!(
                k,
                "expression_case"
                    | "type_case"
                    | "communication_case"
                    | "default_case"
                    | "match_arm"
            ) {
                let id = self.add(n, "branch", txt(n, self.s), &c, false);
                c.parent = Some(id);
            } else if matches!(
                k,
                "go_statement"
                    | "defer_statement"
                    | "await_expression"
                    | "await"
                    | "yield"
                    | "try_expression"
                    | "macro_invocation"
                    | "macro_definition"
                    | "unsafe_block"
                    | "goto_statement"
                    | "try_statement"
                    | "match_statement"
            ) {
                let id = self.add(n, "unsupported", k, &c, false);
                c.parent = Some(id);
                self.warn(n, format!("Unsupported execution semantics: {k}"));
                if matches!(k, "macro_invocation" | "macro_definition") {
                    continue;
                }
            } else if k == "attribute_item" {
                self.warn(
                    n,
                    "Rust attribute: expansion/configuration effects not modeled.",
                );
            } else if matches!(k, "with_statement" | "boolean_operator") {
                self.warn(n, format!("Unsupported execution semantics: {k}"));
            } else if self.lang == Lang::Python
                && c.in_function
                && matches!(k, "import_statement" | "import_from_statement")
            {
                self.warn(n, "Scoped import target left unresolved.");
            }
            pending.extend(
                children(n)
                    .into_iter()
                    .rev()
                    .map(|child| (child, c.clone())),
            );
        }
    }
}
