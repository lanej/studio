//! Conservative HTTP API recognition; destinations remain source expressions, not service identities.
use crate::model::{DestinationKind, HttpCandidate, HttpDestination};
use std::collections::{BTreeMap, BTreeSet};
use tree_sitter::Node;

#[derive(Clone, Copy, PartialEq)]
enum Language {
    Python,
    Go,
    Rust,
    TypeScript,
}
pub(crate) struct Bindings {
    language: Language,
    scopes: BTreeMap<usize, BTreeMap<String, Option<String>>>,
    wildcard_scopes: BTreeSet<usize>,
    mutated: BTreeSet<String>,
}
fn children(n: Node<'_>) -> Vec<Node<'_>> {
    let mut cursor = n.walk();
    n.named_children(&mut cursor).collect()
}
fn text<'a>(n: Node<'_>, source: &'a str) -> &'a str {
    &source[n.byte_range()]
}
fn field<'a>(n: Node<'a>, name: &str) -> Option<Node<'a>> {
    n.child_by_field_name(name)
}
fn callable(n: Node<'_>) -> bool {
    matches!(
        n.kind(),
        "function_definition"
            | "lambda"
            | "function_declaration"
            | "method_declaration"
            | "func_literal"
            | "function_item"
            | "closure_expression"
            | "function_expression"
            | "generator_function"
            | "generator_function_declaration"
            | "arrow_function"
            | "method_definition"
    )
}
fn plain_string(n: Node<'_>, source: &str) -> bool {
    matches!(
        n.kind(),
        "string"
            | "string_literal"
            | "raw_string_literal"
            | "interpreted_string_literal"
            | "template_string"
    ) && !text(n, source).starts_with(['b', 'B', 'f', 'F'])
        && !children(n)
            .iter()
            .any(|v| matches!(v.kind(), "interpolation" | "template_substitution"))
}
fn string_value(n: Node<'_>, source: &str) -> Option<String> {
    let raw = text(n, source);
    if !plain_string(n, source) || raw.contains('\\') {
        return None;
    }
    let quote = raw.chars().next()?;
    if !matches!(quote, '\'' | '"' | '`') {
        return None;
    }
    raw.strip_prefix(quote)?
        .strip_suffix(quote)
        .map(str::to_owned)
}
fn pattern_names(pattern: Node<'_>, source: &str) -> Vec<String> {
    match pattern.kind() {
        "identifier" | "shorthand_property_identifier_pattern" => {
            vec![text(pattern, source).to_owned()]
        }
        "attribute"
        | "member_expression"
        | "subscript"
        | "subscript_expression"
        | "type_annotation"
        | "type_identifier"
        | "predefined_type" => Vec::new(),
        "pair_pattern" | "keyword_pattern" => field(pattern, "value")
            .map(|value| pattern_names(value, source))
            .unwrap_or_default(),
        _ => children(pattern)
            .into_iter()
            .flat_map(|child| pattern_names(child, source))
            .collect(),
    }
}
impl Bindings {
    pub fn new(root: Node<'_>, source: &str, path: &str) -> Self {
        let language = if path.ends_with(".py") {
            Language::Python
        } else if path.ends_with(".go") {
            Language::Go
        } else if path.ends_with(".rs") {
            Language::Rust
        } else {
            Language::TypeScript
        };
        let mut result = Self {
            language,
            scopes: BTreeMap::new(),
            wildcard_scopes: BTreeSet::new(),
            mutated: BTreeSet::new(),
        };
        let mut pending = vec![root];
        while let Some(node) = pending.pop() {
            result.declaration(node, source);
            pending.extend(children(node));
        }
        result
    }
    fn is_scope(&self, n: Node<'_>) -> bool {
        n.parent().is_none()
            || callable(n)
            || match self.language {
                Language::Python => matches!(
                    n.kind(),
                    "class_definition"
                        | "list_comprehension"
                        | "set_comprehension"
                        | "dictionary_comprehension"
                        | "generator_expression"
                ),
                Language::Go => matches!(
                    n.kind(),
                    "block"
                        | "if_statement"
                        | "for_statement"
                        | "expression_switch_statement"
                        | "type_switch_statement"
                        | "communication_case"
                ),
                Language::Rust => matches!(
                    n.kind(),
                    "block" | "mod_item" | "match_arm" | "for_expression"
                ),
                Language::TypeScript => matches!(
                    n.kind(),
                    "statement_block"
                        | "catch_clause"
                        | "for_statement"
                        | "for_in_statement"
                        | "class_declaration"
                ),
            }
    }
    fn scope(&self, mut n: Node<'_>) -> usize {
        while !self.is_scope(n) {
            n = n.parent().expect("a syntax node has a root");
        }
        n.id()
    }
    fn bind(&mut self, at: Node<'_>, name: &str, target: Option<String>) {
        if name.is_empty() {
            return;
        }
        let scope = self.scope(at);
        self.scopes
            .entry(scope)
            .or_default()
            .entry(name.to_owned())
            .and_modify(|binding| *binding = None)
            .or_insert(target);
    }
    fn pattern(&mut self, at: Node<'_>, pattern: Node<'_>, source: &str) {
        for name in pattern_names(pattern, source) {
            self.bind(at, &name, None);
        }
    }
    fn rust_import(&mut self, at: Node<'_>, n: Node<'_>, prefix: &str, source: &str) {
        match n.kind() {
            "use_wildcard" => {
                self.wildcard_scopes.insert(self.scope(at));
            }
            "scoped_use_list" => {
                let path = field(n, "path").map(|p| text(p, source)).unwrap_or("");
                let prefix = if prefix.is_empty() {
                    path.to_owned()
                } else {
                    format!("{prefix}::{path}")
                };
                if let Some(list) = field(n, "list") {
                    self.rust_import(at, list, &prefix, source);
                }
            }
            "use_list" => {
                for child in children(n) {
                    self.rust_import(at, child, prefix, source);
                }
            }
            _ => {
                let path = field(n, "path").unwrap_or(n);
                let raw = text(path, source);
                let full = if prefix.is_empty() {
                    raw.to_owned()
                } else if raw == "self" {
                    prefix.to_owned()
                } else {
                    format!("{prefix}::{raw}")
                };
                let alias = field(n, "alias")
                    .map(|v| text(v, source))
                    .unwrap_or_else(|| full.rsplit("::").next().unwrap_or(""));
                self.bind(at, alias, Some(full.clone()));
            }
        }
    }
    fn declaration(&mut self, n: Node<'_>, source: &str) {
        let parent = n.parent().unwrap_or(n);
        let kind = n.kind();
        match (self.language, kind) {
            (Language::Python, "import_statement") => {
                for child in children(n) {
                    let name = field(child, "name").unwrap_or(child);
                    let target = text(name, source);
                    let alias = field(child, "alias")
                        .map(|v| text(v, source))
                        .unwrap_or_else(|| target.split('.').next().unwrap_or(target));
                    self.bind(parent, alias, Some(target.to_owned()));
                }
                return;
            }
            (Language::Python, "import_from_statement") => {
                let module = field(n, "module_name");
                let prefix = module.map(|v| text(v, source)).unwrap_or("");
                for child in children(n) {
                    if module.is_some_and(|m| m.id() == child.id()) {
                        continue;
                    }
                    if child.kind() == "wildcard_import" {
                        self.wildcard_scopes.insert(self.scope(parent));
                        continue;
                    }
                    let name = field(child, "name").unwrap_or(child);
                    let alias = field(child, "alias").unwrap_or(name);
                    self.bind(
                        parent,
                        text(alias, source),
                        Some(format!("{prefix}.{}", text(name, source))),
                    );
                }
                return;
            }
            (Language::Go, "import_spec") => {
                if let Some(path) = field(n, "path").and_then(|v| string_value(v, source)) {
                    let alias = field(n, "name")
                        .map(|v| text(v, source))
                        .unwrap_or_else(|| path.rsplit('/').next().unwrap_or(""));
                    if alias == "." {
                        self.wildcard_scopes.insert(self.scope(parent));
                    } else {
                        self.bind(parent, alias, Some(path.clone()));
                    }
                }
                return;
            }
            (Language::Rust, "use_declaration") => {
                if let Some(argument) = field(n, "argument") {
                    self.rust_import(parent, argument, "", source);
                }
                return;
            }
            (Language::TypeScript, "import_statement") => {
                let module = field(n, "source").and_then(|v| string_value(v, source));
                let type_only = text(n, source).trim_start().starts_with("import type ");
                for clause in children(n)
                    .into_iter()
                    .filter(|v| v.kind() == "import_clause")
                {
                    for child in children(clause) {
                        match child.kind() {
                            "identifier" => self.bind(
                                parent,
                                text(child, source),
                                if type_only { None } else { module.clone() },
                            ),
                            "namespace_import" => {
                                if let Some(alias) = children(child).last() {
                                    self.bind(
                                        parent,
                                        text(*alias, source),
                                        if type_only { None } else { module.clone() },
                                    );
                                }
                            }
                            "named_imports" => {
                                for specifier in children(child) {
                                    if let Some(name) = field(specifier, "name") {
                                        let alias = field(specifier, "alias").unwrap_or(name);
                                        let target = module
                                            .as_ref()
                                            .map(|m| format!("{m}.{}", text(name, source)));
                                        self.bind(
                                            parent,
                                            text(alias, source),
                                            if type_only
                                                || text(specifier, source).starts_with("type ")
                                            {
                                                None
                                            } else {
                                                target
                                            },
                                        );
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
                return;
            }
            _ => {}
        }
        if callable(n) || matches!(kind, "class_definition" | "class_declaration" | "mod_item") {
            if let Some(name) = field(n, "name") {
                self.bind(parent, text(name, source), None);
            }
            if let Some(parameter) = field(n, "parameter") {
                self.pattern(n, parameter, source);
            }
        }
        let property_write = (self.language == Language::Python
            && matches!(kind, "assignment" | "augmented_assignment"))
            || (self.language == Language::TypeScript
                && matches!(
                    kind,
                    "assignment_expression"
                        | "augmented_assignment_expression"
                        | "update_expression"
                ));
        if property_write
            && let Some(object) = field(n, "left")
                .or_else(|| field(n, "argument"))
                .and_then(|left| field(left, "object"))
                .filter(|object| object.kind() == "identifier")
        {
            self.mutated.insert(text(object, source).to_owned());
        }
        match (self.language, kind) {
            (Language::Python, "parameters" | "lambda_parameters") => {
                for parameter in children(n) {
                    let name = field(parameter, "name")
                        .or_else(|| children(parameter).first().copied())
                        .unwrap_or(parameter);
                    self.pattern(parent, name, source);
                }
            }
            (
                Language::Python,
                "assignment" | "augmented_assignment" | "for_statement" | "for_in_clause",
            ) => {
                if let Some(pattern) = field(n, "left").or_else(|| field(n, "name")) {
                    self.pattern(parent, pattern, source);
                }
            }
            (Language::Python, "named_expression") => {
                let mut at = parent;
                while at.parent().is_some()
                    && (!self.is_scope(at)
                        || matches!(
                            at.kind(),
                            "list_comprehension"
                                | "set_comprehension"
                                | "dictionary_comprehension"
                                | "generator_expression"
                        ))
                {
                    at = at.parent().unwrap();
                }
                if let Some(name) = field(n, "name") {
                    self.pattern(at, name, source);
                }
            }
            (Language::Python, "case_pattern") => self.pattern(parent, n, source),
            (Language::Python, "as_pattern") => {
                if let Some(alias) = field(n, "alias") {
                    self.pattern(parent, alias, source);
                }
            }
            (Language::Python, "global_statement" | "nonlocal_statement") => {
                for name in children(n) {
                    self.mutated.insert(text(name, source).to_owned());
                }
            }
            (
                Language::Go,
                "parameter_declaration"
                | "variadic_parameter_declaration"
                | "var_spec"
                | "const_spec"
                | "type_spec"
                | "type_alias",
            ) => {
                let mut cursor = n.walk();
                for name in n.children_by_field_name("name", &mut cursor) {
                    self.bind(parent, text(name, source), None);
                }
            }
            (Language::Go, "type_switch_statement") => {
                if let Some(alias) = field(n, "alias") {
                    self.pattern(n, alias, source);
                }
            }
            (Language::Rust, "closure_parameters") => {
                for parameter in children(n) {
                    self.pattern(parent, parameter, source);
                }
            }
            (Language::Go, "short_var_declaration" | "range_clause" | "receive_statement") => {
                if let Some(left) = field(n, "left") {
                    self.pattern(parent, left, source);
                }
            }
            (
                Language::Rust,
                "parameter" | "let_declaration" | "for_expression" | "let_condition" | "match_arm",
            ) => {
                if let Some(pattern) = field(n, "pattern") {
                    self.pattern(parent, pattern, source);
                }
            }
            (
                Language::Rust,
                "const_item"
                | "static_item"
                | "struct_item"
                | "enum_item"
                | "type_item"
                | "extern_crate_declaration",
            ) => {
                if let Some(name) = field(n, "alias").or_else(|| field(n, "name")) {
                    self.bind(parent, text(name, source), None);
                }
            }
            (Language::TypeScript, "variable_declarator") => {
                if let Some(name) = field(n, "name") {
                    let mut at = parent;
                    if parent.kind() == "variable_declaration" {
                        while at.parent().is_some() && !callable(at) {
                            at = at.parent().unwrap();
                        }
                    }
                    self.pattern(at, name, source);
                }
            }
            (Language::TypeScript, "required_parameter" | "optional_parameter") => {
                if let Some(pattern) = field(n, "pattern").or_else(|| field(n, "name")) {
                    self.pattern(parent, pattern, source);
                }
            }
            (Language::TypeScript, "for_in_statement") => {
                if let Some(left) = field(n, "left") {
                    let mut at = n;
                    if field(n, "kind").is_some_and(|kind| text(kind, source) == "var") {
                        while at.parent().is_some() && !callable(at) {
                            at = at.parent().unwrap();
                        }
                    }
                    self.pattern(at, left, source);
                    if field(n, "kind").is_none() && left.kind() == "identifier" {
                        self.mutated.insert(text(left, source).to_owned());
                    }
                }
            }
            (Language::TypeScript, "import_alias" | "enum_declaration" | "internal_module") => {
                if let Some(name) = field(n, "name").or_else(|| children(n).first().copied()) {
                    self.pattern(parent, name, source);
                }
            }
            (Language::TypeScript, "catch_clause") => {
                if let Some(parameter) = field(n, "parameter") {
                    self.pattern(n, parameter, source);
                }
            }
            (
                Language::TypeScript,
                "assignment_expression" | "augmented_assignment_expression" | "update_expression",
            ) => {
                if let Some(left) = field(n, "left").or_else(|| field(n, "argument")) {
                    self.mutated.extend(pattern_names(left, source));
                }
            }
            _ => {}
        }
    }
    fn lookup(&self, mut at: Node<'_>, name: &str) -> Option<String> {
        if self.mutated.contains(name) {
            return None;
        }
        loop {
            if self.is_scope(at) {
                if let Some(binding) = self.scopes.get(&at.id()).and_then(|scope| scope.get(name)) {
                    return binding.clone();
                }
                if self.wildcard_scopes.contains(&at.id()) {
                    return None;
                }
            }
            let Some(parent) = at.parent() else {
                break;
            };
            at = parent;
        }
        match (self.language, name) {
            (Language::TypeScript, "fetch") => Some("fetch".into()),
            (Language::Rust, "reqwest") => Some("reqwest".into()),
            _ => None,
        }
    }
    pub fn detect(&self, call: Node<'_>, source: &str) -> Option<HttpCandidate> {
        let function = field(call, "function")?;
        let canonical = if function.kind() == "identifier" {
            self.lookup(call, text(function, source))?
        } else {
            let object = field(function, "object")
                .or_else(|| field(function, "operand"))
                .or_else(|| field(function, "path"))?;
            let member = field(function, "attribute")
                .or_else(|| field(function, "property"))
                .or_else(|| field(function, "field"))
                .or_else(|| field(function, "name"))?;
            if object.kind() != "identifier" {
                return None;
            }
            let base = self.lookup(call, text(object, source))?;
            format!(
                "{base}{}{}",
                if self.language == Language::Rust {
                    "::"
                } else {
                    "."
                },
                text(member, source)
            )
        };
        let mut arguments = children(field(call, "arguments")?);
        arguments.retain(|n| !matches!(n.kind(), "comment" | "line_comment" | "block_comment"));
        let destination = arguments.first().copied()?;
        let (detector, method) = match self.language {
            Language::Python | Language::TypeScript
                if (self.language == Language::Python
                    && (canonical.starts_with("requests.") || canonical.starts_with("httpx.")))
                    || (self.language == Language::TypeScript
                        && canonical.starts_with("axios.")) =>
            {
                let (library, method) = canonical.split_once('.')?;
                if !["requests", "httpx", "axios"].contains(&library)
                    || !["get", "post", "put", "patch", "delete", "head", "options"]
                        .contains(&method)
                {
                    return None;
                }
                (canonical.clone(), Some(method.to_ascii_uppercase()))
            }
            Language::Go => {
                let method = match canonical.as_str() {
                    "net/http.Get" => "GET",
                    "net/http.Head" => "HEAD",
                    "net/http.Post" | "net/http.PostForm" => "POST",
                    _ => return None,
                };
                (canonical.clone(), Some(method.into()))
            }
            Language::Rust if canonical == "reqwest::get" => {
                (canonical.clone(), Some("GET".into()))
            }
            Language::TypeScript
                if matches!(
                    canonical.as_str(),
                    "fetch" | "node-fetch" | "node-fetch.default"
                ) =>
            {
                let default_method = plain_string(destination, source).then(|| "GET".to_owned());
                let method = if arguments.len() == 1 {
                    default_method.clone()
                } else if arguments[1].kind() == "object" {
                    let mut method = default_method;
                    for property in children(arguments[1]) {
                        if property.kind() != "pair" {
                            method = None;
                            continue;
                        }
                        let key = field(property, "key")?;
                        let key = string_value(key, source)
                            .unwrap_or_else(|| text(key, source).to_owned());
                        if key == "method" {
                            method = field(property, "value")
                                .and_then(|v| string_value(v, source))
                                .map(|v| v.to_ascii_uppercase());
                        }
                        if key.starts_with('[') {
                            method = None;
                        }
                    }
                    method
                } else {
                    None
                };
                (canonical.clone(), method)
            }
            _ => return None,
        };
        let destination = if destination.kind() == "keyword_argument" {
            let name = field(destination, "name")?;
            if text(name, source) != "url" {
                return None;
            }
            field(destination, "value")?
        } else {
            destination
        };
        let language = match self.language {
            Language::Python => "python",
            Language::Go => "go",
            Language::Rust => "rust",
            Language::TypeScript => "typescript",
        };
        Some(HttpCandidate {
            detector: format!("{language}.{detector}"),
            method,
            destination: HttpDestination {
                kind: if plain_string(destination, source) {
                    DestinationKind::Literal
                } else {
                    DestinationKind::Expression
                },
                text: text(destination, source).into(),
            },
        })
    }
}
