//! TypeScript syntax evidence. Resolution is limited to lexical, immutable references.
use crate::model::{Graph, Source, digest};
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;
use tree_sitter::{Node, Parser, Tree};

type Bindings = BTreeMap<String, Option<String>>;
type Scope = Rc<Bindings>;
struct File<'a> {
    path: &'a str,
    text: &'a str,
    tree: Tree,
    mutated: BTreeSet<String>,
}
fn children(node: Node<'_>) -> Vec<Node<'_>> {
    let mut cursor = node.walk();
    node.named_children(&mut cursor).collect()
}
fn descendants(node: Node<'_>) -> Vec<Node<'_>> {
    let mut result = Vec::new();
    let mut pending = vec![node];
    while let Some(node) = pending.pop() {
        result.push(node);
        pending.extend(children(node).into_iter().rev());
    }
    result
}
fn text<'a>(node: Node<'_>, source: &'a str) -> &'a str {
    &source[node.byte_range()]
}
fn location(path: &str, node: Node<'_>) -> Source {
    Source {
        path: path.into(),
        line: node.start_position().row + 1,
        end_line: (node.end_position().row + usize::from(node.end_position().column > 0))
            .max(node.start_position().row + 1),
    }
}
fn symbol(path: &str, name: &str, node: Node<'_>) -> String {
    format!("typescript:{path}::{name}@{}", node.start_byte())
}
fn callable(node: Node<'_>) -> bool {
    matches!(
        node.kind(),
        "function_declaration"
            | "generator_function_declaration"
            | "function_expression"
            | "generator_function"
            | "arrow_function"
            | "method_definition"
    )
}
fn declaration_kind(node: Node<'_>) -> Option<&'static str> {
    if callable(node) {
        Some("function")
    } else {
        match node.kind() {
            "class_declaration" | "abstract_class_declaration" | "class" => Some("class"),
            "interface_declaration" => Some("interface"),
            "type_alias_declaration" => Some("type"),
            _ => None,
        }
    }
}
fn declared_name<'a>(node: Node<'_>, source: &'a str) -> Option<&'a str> {
    if let Some(parent) = node.parent()
        && parent.kind() == "variable_declarator"
        && parent
            .child_by_field_name("value")
            .is_some_and(|value| value.id() == node.id())
        && let Some(name) = parent.child_by_field_name("name")
        && name.kind() == "identifier"
    {
        return Some(text(name, source));
    }
    node.child_by_field_name("name")
        .map(|name| text(name, source))
}
fn pattern_names(node: Node<'_>, source: &str) -> Vec<String> {
    match node.kind() {
        "identifier" | "shorthand_property_identifier_pattern" => vec![text(node, source).into()],
        "required_parameter" | "optional_parameter" => node
            .child_by_field_name("pattern")
            .or_else(|| node.child_by_field_name("name"))
            .map(|pattern| pattern_names(pattern, source))
            .unwrap_or_default(),
        "pair_pattern" => node
            .child_by_field_name("value")
            .map(|value| pattern_names(value, source))
            .unwrap_or_default(),
        "assignment_pattern" | "object_assignment_pattern" => node
            .child_by_field_name("left")
            .map(|value| pattern_names(value, source))
            .unwrap_or_default(),
        "array_pattern"
        | "object_pattern"
        | "rest_pattern"
        | "formal_parameters"
        | "parenthesized_expression"
        | "non_null_expression"
        | "as_expression" => children(node)
            .into_iter()
            .flat_map(|child| pattern_names(child, source))
            .collect(),
        _ => Vec::new(),
    }
}
fn is_const(node: Node<'_>) -> bool {
    node.parent().is_some_and(|parent| {
        parent.kind() == "lexical_declaration"
            && parent
                .child_by_field_name("kind")
                .is_some_and(|kind| kind.kind() == "const")
    })
}
fn insert_binding(bindings: &mut Bindings, name: String, target: Option<String>) {
    use std::collections::btree_map::Entry;
    match bindings.entry(name) {
        Entry::Vacant(entry) => {
            entry.insert(target);
        }
        Entry::Occupied(mut entry) => {
            entry.insert(None);
        }
    }
}
fn direct_bindings(node: Node<'_>, file: &File<'_>) -> Bindings {
    let mut bindings = Bindings::new();
    let direct = if node.kind() == "switch_body" {
        children(node).into_iter().flat_map(children).collect()
    } else {
        children(node)
    };
    for child in direct {
        let declaration = if child.kind() == "export_statement" {
            child.child_by_field_name("declaration").unwrap_or(child)
        } else {
            child
        };
        if matches!(
            declaration.kind(),
            "function_declaration"
                | "generator_function_declaration"
                | "class_declaration"
                | "abstract_class_declaration"
        ) {
            if let Some(name) = declared_name(declaration, file.text) {
                let target =
                    (!file.mutated.contains(name)).then(|| symbol(file.path, name, declaration));
                insert_binding(&mut bindings, name.into(), target);
            }
        } else if matches!(
            declaration.kind(),
            "enum_declaration" | "internal_module" | "import_alias"
        ) {
            if let Some(name) = declaration.child_by_field_name("name").or_else(|| {
                (declaration.kind() == "import_alias")
                    .then(|| children(declaration).first().copied())
                    .flatten()
            }) {
                insert_binding(&mut bindings, text(name, file.text).into(), None);
            }
        } else if matches!(
            declaration.kind(),
            "lexical_declaration" | "variable_declaration"
        ) {
            for variable in children(declaration)
                .into_iter()
                .filter(|n| n.kind() == "variable_declarator")
            {
                if let Some(name) = variable.child_by_field_name("name") {
                    let value = variable.child_by_field_name("value");
                    for binding in pattern_names(name, file.text) {
                        let target = value
                            .filter(|value| callable(*value) || value.kind() == "class")
                            .filter(|_| {
                                name.kind() == "identifier"
                                    && is_const(variable)
                                    && !file.mutated.contains(&binding)
                            })
                            .map(|value| symbol(file.path, &binding, value));
                        insert_binding(&mut bindings, binding, target);
                    }
                }
            }
        }
    }
    bindings
}
fn fingerprint(node: Node<'_>, source: &str, setup: bool) -> String {
    let mut result = String::new();
    let mut pending = vec![node];
    while let Some(part) = pending.pop() {
        if part.kind() == "comment"
            || (setup && part.id() != node.id() && declaration_kind(part).is_some())
        {
            continue;
        }
        if part.child_count() == 0 {
            result.push_str(part.kind());
            result.push(':');
            result.push_str(text(part, source));
            result.push('\0');
        } else {
            let mut cursor = part.walk();
            pending.extend(
                part.children(&mut cursor)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev(),
            );
        }
    }
    digest(result)
}
fn resolve_path(path: &str, specifier: &str, paths: &BTreeSet<&str>) -> Option<String> {
    if !specifier.starts_with('.') {
        return None;
    }
    let mut components: Vec<&str> = path
        .rsplit_once('/')
        .map(|(dir, _)| dir.split('/').collect())
        .unwrap_or_default();
    for component in specifier.split('/') {
        match component {
            "." | "" => {}
            ".." => {
                components.pop()?;
            }
            name => components.push(name),
        }
    }
    let base = components.join("/");
    let base = base
        .strip_suffix(".js")
        .or_else(|| base.strip_suffix(".jsx"))
        .unwrap_or(&base);
    let candidates = [
        base.to_string(),
        format!("{base}.ts"),
        format!("{base}.tsx"),
        format!("{base}/index.ts"),
        format!("{base}/index.tsx"),
    ];
    let matches: Vec<_> = candidates
        .into_iter()
        .filter(|candidate| paths.contains(candidate.as_str()))
        .collect();
    (matches.len() == 1).then(|| matches[0].clone())
}
fn unquote(value: &str) -> Option<&str> {
    let first = value.as_bytes().first()?;
    if !matches!(first, b'\'' | b'"') || value.as_bytes().last()? != first {
        return None;
    }
    let value = &value[1..value.len() - 1];
    (!value.contains('\\')).then_some(value)
}
fn has_token(node: Node<'_>, kind: &str) -> bool {
    let mut cursor = node.walk();
    node.children(&mut cursor).any(|child| child.kind() == kind)
}
fn exports(file: &File<'_>) -> Bindings {
    let locals = direct_bindings(file.tree.root_node(), file);
    let mut result = Bindings::new();
    for export in children(file.tree.root_node())
        .into_iter()
        .filter(|node| node.kind() == "export_statement")
    {
        if export.child_by_field_name("source").is_some() || has_token(export, "type") {
            continue;
        }
        if let Some(declaration) = export.child_by_field_name("declaration") {
            if has_token(export, "default") {
                let target = declared_name(declaration, file.text)
                    .and_then(|name| locals.get(name).cloned().flatten());
                insert_binding(&mut result, "default".into(), target);
            } else {
                let declarations = if matches!(
                    declaration.kind(),
                    "lexical_declaration" | "variable_declaration"
                ) {
                    children(declaration)
                } else {
                    vec![declaration]
                };
                for declaration in declarations {
                    let name = if declaration.kind() == "variable_declarator" {
                        declaration
                            .child_by_field_name("name")
                            .filter(|name| name.kind() == "identifier")
                            .map(|name| text(name, file.text))
                    } else {
                        declared_name(declaration, file.text)
                    };
                    if let Some(name) = name {
                        insert_binding(
                            &mut result,
                            name.into(),
                            locals.get(name).cloned().flatten(),
                        );
                    }
                }
            }
        } else if let Some(value) = export.child_by_field_name("value") {
            let target = if callable(value) || value.kind() == "class" {
                let name = declared_name(value, file.text).unwrap_or("default");
                Some(symbol(file.path, name, value))
            } else if value.kind() == "identifier" {
                locals.get(text(value, file.text)).cloned().flatten()
            } else {
                None
            };
            insert_binding(&mut result, "default".into(), target);
        } else {
            for specifier in descendants(export)
                .into_iter()
                .filter(|node| node.kind() == "export_specifier")
            {
                if has_token(specifier, "type") {
                    continue;
                }
                if let Some(name) = specifier.child_by_field_name("name") {
                    let alias = specifier.child_by_field_name("alias").unwrap_or(name);
                    insert_binding(
                        &mut result,
                        text(alias, file.text).into(),
                        locals.get(text(name, file.text)).cloned().flatten(),
                    );
                }
            }
        }
    }
    result
}
fn imports(
    file: &File<'_>,
    all_exports: &BTreeMap<String, Bindings>,
    paths: &BTreeSet<&str>,
    graph: &mut Graph,
) -> Bindings {
    let mut result = Bindings::new();
    for import in children(file.tree.root_node())
        .into_iter()
        .filter(|node| node.kind() == "import_statement")
    {
        let specifier = import
            .child_by_field_name("source")
            .and_then(|node| unquote(text(node, file.text)));
        let exported = specifier
            .and_then(|specifier| resolve_path(file.path, specifier, paths))
            .and_then(|path| all_exports.get(&path));
        let type_only = has_token(import, "type");
        let mut unresolved = false;
        for clause in children(import)
            .into_iter()
            .filter(|node| node.kind() == "import_clause")
        {
            for child in children(clause) {
                if child.kind() == "identifier" {
                    let target = (!type_only)
                        .then(|| exported.and_then(|map| map.get("default").cloned().flatten()))
                        .flatten();
                    unresolved |= target.is_none();
                    insert_binding(&mut result, text(child, file.text).into(), target);
                } else if child.kind() == "named_imports" {
                    for specifier in children(child) {
                        if let Some(name) = specifier.child_by_field_name("name") {
                            let alias = specifier.child_by_field_name("alias").unwrap_or(name);
                            let target = if type_only || has_token(specifier, "type") {
                                None
                            } else {
                                exported.and_then(|map| {
                                    map.get(text(name, file.text)).cloned().flatten()
                                })
                            };
                            unresolved |= target.is_none();
                            insert_binding(&mut result, text(alias, file.text).into(), target);
                        }
                    }
                } else if child.kind() == "namespace_import" {
                    for name in children(child)
                        .into_iter()
                        .filter(|node| node.kind() == "identifier")
                    {
                        insert_binding(&mut result, text(name, file.text).into(), None);
                    }
                    unresolved = true;
                }
            }
        }
        if unresolved {
            graph.warn(file.path, import.start_position().row + 1, "TypeScript import has unresolved or type-only bindings; package, namespace and re-export resolution is not modeled.");
        }
    }
    result
}

pub(crate) fn extract(
    files: &BTreeMap<String, String>,
    graph: &mut Graph,
) -> Vec<crate::references::Unit> {
    let mut reference_units = Vec::new();
    let mut parsed = Vec::new();
    for (path, source) in files
        .iter()
        .filter(|(path, _)| path.ends_with(".ts") || path.ends_with(".tsx"))
    {
        graph.source_hashes.insert(path.clone(), digest(source));
        let mut parser = Parser::new();
        let language = if path.ends_with(".tsx") {
            tree_sitter_typescript::LANGUAGE_TSX
        } else {
            tree_sitter_typescript::LANGUAGE_TYPESCRIPT
        };
        let tree = if source.len() <= 2_000_000 && parser.set_language(&language.into()).is_ok() {
            parser.parse(source, None)
        } else {
            None
        };
        let valid = tree.as_ref().is_some_and(|tree| {
            let mut pending = vec![(tree.root_node(), 0)];
            if tree.root_node().has_error() {
                return false;
            }
            while let Some((node, depth)) = pending.pop() {
                if depth > 256 {
                    return false;
                }
                pending.extend(children(node).into_iter().map(|child| (child, depth + 1)));
            }
            true
        });
        if !valid {
            graph.omitted_paths.insert(path.clone());
            graph.warn(
                path,
                1,
                "TypeScript source omitted: parse error, parser failure, size or nesting limit.",
            );
            continue;
        }
        let tree = tree.expect("validated parse");
        let mutated = descendants(tree.root_node())
            .into_iter()
            .filter(|node| {
                matches!(
                    node.kind(),
                    "assignment_expression"
                        | "augmented_assignment_expression"
                        | "update_expression"
                ) || (node.kind() == "for_in_statement"
                    && node.child_by_field_name("kind").is_none())
            })
            .filter_map(|node| {
                node.child_by_field_name("left")
                    .or_else(|| node.child_by_field_name("argument"))
            })
            .flat_map(|node| pattern_names(node, source))
            .collect();
        parsed.push(File {
            path,
            text: source,
            tree,
            mutated,
        });
    }
    let paths = parsed.iter().map(|file| file.path).collect();
    let all_exports = parsed
        .iter()
        .map(|file| (file.path.into(), exports(file)))
        .collect();
    for file in &parsed {
        let imported = imports(file, &all_exports, &paths, graph);
        let mut extractor = Extractor {
            file,
            graph,
            http: crate::http::Bindings::new(file.tree.root_node(), file.text, file.path),
        };
        extractor.visit(
            file.tree.root_node(),
            None,
            &format!("typescript:{}", file.path),
            &[Rc::new(imported)],
        );
        reference_units.push(crate::references::collect(
            file.path,
            file.text,
            file.tree.root_node(),
            graph,
        ));
    }
    reference_units
}

struct Extractor<'a, 'b> {
    http: crate::http::Bindings,
    file: &'a File<'a>,
    graph: &'b mut Graph,
}
impl Extractor<'_, '_> {
    fn visit(&mut self, node: Node<'_>, parent: Option<String>, owner: &str, scopes: &[Scope]) {
        let mut parent = parent;
        let mut owner = owner.to_string();
        let mut scopes = scopes.to_vec();
        let kind = node.kind();
        if kind == "program" {
            parent = Some(self.add(node, "module", self.file.path, &owner, None, true));
            let mut bindings = direct_bindings(node, self.file);
            // `var` is function scoped even when declared in a nested block.
            self.hoisted(node, &mut bindings);
            scopes.push(Rc::new(bindings));
        } else if let Some(declaration) = declaration_kind(node) {
            let name = declared_name(node, self.file.text)
                .map(str::to_string)
                .unwrap_or_else(|| {
                    if node.parent().is_some_and(|parent| {
                        parent.kind() == "export_statement" && has_token(parent, "default")
                    }) {
                        "default".into()
                    } else {
                        format!("anonymous@{}", node.start_position().row + 1)
                    }
                });
            let declaration_symbol = symbol(self.file.path, &name, node);
            owner = format!("{owner}::{name}");
            parent = Some(self.add(
                node,
                declaration,
                &name,
                &owner,
                parent,
                declaration == "class",
            ));
            if matches!(declaration, "function" | "class")
                && kind != "method_definition"
                && !self.file.mutated.contains(&name)
            {
                self.graph.nodes.last_mut().unwrap().symbol = Some(declaration_symbol.clone());
            }
            if declaration == "class" {
                let mut bindings = Bindings::new();
                if let Some(name) = node.child_by_field_name("name") {
                    bindings.insert(
                        text(name, self.file.text).into(),
                        Some(declaration_symbol.clone()),
                    );
                }
                scopes.push(Rc::new(bindings));
            }
            if declaration == "function" {
                let mut bindings = Bindings::new();
                if let Some(parameters) = node
                    .child_by_field_name("parameters")
                    .or_else(|| node.child_by_field_name("parameter"))
                {
                    for name in pattern_names(parameters, self.file.text) {
                        bindings.insert(name, None);
                    }
                }
                if matches!(kind, "function_expression" | "generator_function")
                    && let Some(name) = node.child_by_field_name("name")
                {
                    bindings
                        .entry(text(name, self.file.text).into())
                        .or_insert(Some(declaration_symbol));
                }
                self.hoisted(node, &mut bindings);
                scopes.push(Rc::new(bindings));
            }
        } else if matches!(kind, "statement_block" | "switch_body") {
            scopes.push(Rc::new(direct_bindings(node, self.file)));
        } else if kind == "catch_clause" {
            let mut bindings = Bindings::new();
            if let Some(parameter) = node.child_by_field_name("parameter") {
                for name in pattern_names(parameter, self.file.text) {
                    bindings.insert(name, None);
                }
            }
            scopes.push(Rc::new(bindings));
        } else if matches!(
            kind,
            "for_statement" | "for_in_statement" | "while_statement" | "do_statement"
        ) {
            let mut bindings = direct_bindings(node, self.file);
            if let Some(left) = node.child_by_field_name("left") {
                for name in pattern_names(left, self.file.text) {
                    bindings.insert(name, None);
                }
            }
            scopes.push(Rc::new(bindings));
            parent = Some(self.add(node, "loop", kind, &owner, parent, false));
        } else if matches!(kind, "call_expression" | "new_expression") {
            let function = node
                .child_by_field_name("function")
                .or_else(|| node.child_by_field_name("constructor"));
            if let Some(function) = function {
                let target = (function.kind() == "identifier")
                    .then(|| Self::lookup(text(function, self.file.text), &scopes))
                    .flatten();
                self.add_reference(
                    node,
                    "call",
                    text(function, self.file.text),
                    &owner,
                    parent.clone(),
                    target,
                );
                self.graph.nodes.last_mut().unwrap().http = self.http.detect(node, self.file.text);
            }
        } else if matches!(kind, "jsx_opening_element" | "jsx_self_closing_element") {
            if let Some(name) = node.child_by_field_name("name") {
                let label = text(name, self.file.text);
                if (name.kind() == "identifier"
                    && label
                        .chars()
                        .next()
                        .is_some_and(|first| !first.is_ascii_lowercase()))
                    || name.kind() == "member_expression"
                {
                    let target = (name.kind() == "identifier")
                        .then(|| Self::lookup(label, &scopes))
                        .flatten();
                    self.add_reference(
                        node,
                        "jsx-reference",
                        label,
                        &owner,
                        parent.clone(),
                        target,
                    );
                }
            }
        } else if matches!(
            kind,
            "if_statement" | "ternary_expression" | "switch_statement"
        ) {
            parent = Some(self.add(node, "condition", kind, &owner, parent, false));
        } else if matches!(kind, "switch_case" | "switch_default") {
            parent = Some(self.add(node, "branch", kind, &owner, parent, false));
        } else if matches!(
            kind,
            "return_statement" | "throw_statement" | "yield_expression"
        ) {
            parent = Some(self.add(
                node,
                if kind == "throw_statement" {
                    "raise"
                } else {
                    "return"
                },
                text(node, self.file.text),
                &owner,
                parent,
                false,
            ));
        } else if matches!(
            kind,
            "enum_declaration"
                | "internal_module"
                | "ambient_declaration"
                | "decorator"
                | "with_statement"
        ) {
            parent = Some(self.add(node, "unsupported", kind, &owner, parent, false));
            self.graph.warn(
                self.file.path,
                node.start_position().row + 1,
                format!(
                    "TypeScript {kind}: runtime/type transformation semantics are not modeled."
                ),
            );
            // Ambient declarations and namespace bindings cannot justify runtime references.
            if matches!(
                kind,
                "ambient_declaration" | "internal_module" | "enum_declaration" | "with_statement"
            ) {
                return;
            }
        }
        for child in children(node) {
            self.visit(child, parent.clone(), &owner, &scopes);
        }
    }
    fn hoisted(&self, node: Node<'_>, scope: &mut Bindings) {
        let mut pending = children(node);
        while let Some(child) = pending.pop() {
            if callable(child) {
                continue;
            }
            if child.kind() == "variable_declaration" {
                for variable in children(child) {
                    if let Some(name) = variable.child_by_field_name("name") {
                        for name in pattern_names(name, self.file.text) {
                            scope.insert(name, None);
                        }
                    }
                }
            }
            pending.extend(children(child));
        }
    }
    fn lookup(name: &str, scopes: &[Scope]) -> Option<String> {
        scopes
            .iter()
            .rev()
            .find_map(|scope| scope.get(name))
            .cloned()
            .flatten()
    }
    fn add(
        &mut self,
        node: Node<'_>,
        kind: &str,
        label: &str,
        owner: &str,
        parent: Option<String>,
        setup: bool,
    ) -> String {
        self.graph.node(
            kind,
            label,
            owner,
            location(self.file.path, node),
            fingerprint(node, self.file.text, setup),
            parent,
        )
    }
    fn add_reference(
        &mut self,
        node: Node<'_>,
        kind: &str,
        label: &str,
        owner: &str,
        parent: Option<String>,
        target: Option<String>,
    ) {
        self.add(node, kind, label, owner, parent, false);
        self.graph.nodes.last_mut().unwrap().target = target;
    }
}
