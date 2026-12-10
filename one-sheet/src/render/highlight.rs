//! Language-aware excerpt colors, independent of text shaping and layout.
use anyhow::{Context, Result};
use serde::Serialize;
use tree_sitter_highlight::{HighlightConfiguration, HighlightEvent, Highlighter};

pub(super) const PLAIN: &str = "#e6edf3";
const NAMES: &[&str] = &[
    "comment",
    "string",
    "constant",
    "number",
    "boolean",
    "keyword",
    "operator",
    "function",
    "constructor",
    "type",
    "tag",
    "attribute",
    "variable.builtin",
];
const COLORS: &[&str] = &[
    "#8b949e", "#a5d6ff", "#79c0ff", "#79c0ff", "#79c0ff", "#ff7b72", "#ff7b72", "#d2a8ff",
    "#ffa657", "#ffa657", "#7ee787", "#79c0ff", "#79c0ff",
];

#[derive(Clone, Debug, Serialize)]
pub(super) struct Span {
    pub start: usize,
    pub end: usize,
    pub kind: &'static str,
    pub color: &'static str,
}

#[derive(Clone)]
pub(super) struct Highlighted {
    pub language: Option<&'static str>,
    pub spans: Vec<Span>,
}

pub(super) fn source(path: &str, text: &str) -> Result<Highlighted> {
    let extension = path.rsplit('.').next().unwrap_or("");
    let (language, name, query) = match extension {
        "py" => (
            tree_sitter_python::LANGUAGE.into(),
            "python",
            tree_sitter_python::HIGHLIGHTS_QUERY.to_owned(),
        ),
        "go" => (
            tree_sitter_go::LANGUAGE.into(),
            "go",
            tree_sitter_go::HIGHLIGHTS_QUERY.to_owned(),
        ),
        "rs" => (
            tree_sitter_rust::LANGUAGE.into(),
            "rust",
            tree_sitter_rust::HIGHLIGHTS_QUERY.to_owned(),
        ),
        "ts" | "tsx" => {
            let language = if extension == "tsx" {
                tree_sitter_typescript::LANGUAGE_TSX
            } else {
                tree_sitter_typescript::LANGUAGE_TYPESCRIPT
            };
            let query = format!(
                "{}\n{}\n{}",
                tree_sitter_javascript::HIGHLIGHT_QUERY,
                if extension == "tsx" {
                    tree_sitter_javascript::JSX_HIGHLIGHT_QUERY
                } else {
                    ""
                },
                tree_sitter_typescript::HIGHLIGHTS_QUERY
            );
            (
                language.into(),
                if extension == "tsx" {
                    "tsx"
                } else {
                    "typescript"
                },
                query,
            )
        }
        _ => {
            return Ok(Highlighted {
                language: None,
                spans: Vec::new(),
            });
        }
    };
    let mut config = HighlightConfiguration::new(language, name, &query, "", "")
        .context("invalid bundled syntax highlighting query")?;
    config.configure(NAMES);
    let mut highlighter = Highlighter::new();
    let events = highlighter
        .highlight(&config, text.as_bytes(), None, |_| None)
        .context("cannot highlight excerpt")?;
    let mut stack = Vec::new();
    let mut spans = Vec::new();
    for event in events {
        match event.context("cannot highlight excerpt")? {
            HighlightEvent::HighlightStart(highlight) => stack.push(highlight.0),
            HighlightEvent::HighlightEnd => {
                stack.pop();
            }
            HighlightEvent::Source { start, end } => {
                if let Some(&index) = stack.last() {
                    spans.push(Span {
                        start,
                        end,
                        kind: NAMES[index],
                        color: COLORS[index],
                    });
                }
            }
        }
    }
    Ok(Highlighted {
        language: Some(name),
        spans,
    })
}

/// Inline fragments use the source grammar when known; bare references need no invented wrapper code.
pub(super) fn fragment(path: Option<&str>, text: &str) -> Result<Highlighted> {
    let mut result = source(path.unwrap_or(""), text)?;
    let bytes = text.as_bytes();
    let mut at = 0;
    while at < bytes.len() {
        let start = at;
        let ch = text[at..].chars().next().unwrap();
        let (end, kind, color) = if ch.is_alphabetic() || ch == '_' {
            at += ch.len_utf8();
            while at < bytes.len() {
                let c = text[at..].chars().next().unwrap();
                if !c.is_alphanumeric() && c != '_' {
                    break;
                }
                at += c.len_utf8();
            }
            let token = &text[start..at];
            let tail = text[at..].trim_start();
            let bare = text.chars().all(|c| c.is_alphanumeric() || c == '_');
            let qualified = text
                .chars()
                .all(|c| c.is_alphanumeric() || matches!(c, '_' | '.' | ':'));
            if matches!(
                token,
                "true" | "false" | "True" | "False" | "None" | "null" | "nil"
            ) && result.language.is_none()
                || token.chars().all(|c| !c.is_lowercase()) && token.chars().any(char::is_uppercase)
            {
                (at, "constant", COLORS[2])
            } else if ch.is_uppercase() {
                (at, "type", COLORS[9])
            } else if tail.starts_with('(')
                || tail.starts_with("!(")
                || bare
                || (qualified && at == text.len())
            {
                (at, "function", COLORS[7])
            } else {
                continue;
            }
        } else if result.language.is_none() && (ch == '\'' || ch == '"') {
            at += 1;
            let mut escaped = false;
            while at < bytes.len() {
                let c = text[at..].chars().next().unwrap();
                at += c.len_utf8();
                if !escaped && c == ch {
                    break;
                }
                escaped = !escaped && c == '\\';
            }
            (at, "string", COLORS[1])
        } else if result.language.is_none() && ch.is_ascii_digit() {
            at += 1;
            while at < bytes.len()
                && (bytes[at].is_ascii_alphanumeric() || matches!(bytes[at], b'.' | b'_'))
            {
                at += 1;
            }
            (at, "number", COLORS[3])
        } else {
            at += ch.len_utf8();
            continue;
        };
        if !result
            .spans
            .iter()
            .any(|span| span.start < end && start < span.end)
        {
            result.spans.push(Span {
                start,
                end,
                kind,
                color,
            });
        }
    }
    result.spans.sort_by_key(|s| s.start);
    Ok(result)
}

pub(super) fn language(path: &str) -> Option<&'static str> {
    match path.rsplit('.').next()? {
        "py" => Some("python"),
        "go" => Some("go"),
        "rs" => Some("rust"),
        "ts" => Some("typescript"),
        "tsx" => Some("tsx"),
        _ => None,
    }
}

/// Infer one grammar from cited evidence, falling back to a single-language capture.
pub(super) fn source_path(analysis: &crate::session::Analysis, ids: &[String]) -> Option<String> {
    let mut paths = Vec::new();
    for id in ids {
        if let Some(n) = analysis.graph.detail.nodes.iter().find(|n| n.id == *id) {
            paths.extend(
                [n.before.as_ref(), n.after.as_ref()]
                    .into_iter()
                    .flatten()
                    .map(|n| n.source.path.as_str()),
            );
        }
        if let Some(e) = analysis.graph.detail.edges.iter().find(|e| e.id == *id) {
            paths.extend(e.before.iter().chain(&e.after).map(|s| s.path.as_str()));
        }
    }
    if paths.is_empty() {
        paths.extend(
            analysis
                .source_paths
                .before
                .iter()
                .chain(&analysis.source_paths.after)
                .map(String::as_str),
        );
    }
    let languages: std::collections::BTreeSet<_> =
        paths.iter().filter_map(|p| language(p)).collect();
    if languages.len() != 1 {
        return None;
    }
    paths
        .into_iter()
        .find(|p| language(p).is_some())
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    #[test]
    fn unsupported_files_remain_plain() {
        let result = super::source("notes.txt", "return \"literal\"").unwrap();
        assert!(result.language.is_none());
        assert!(result.spans.is_empty());
    }
}
