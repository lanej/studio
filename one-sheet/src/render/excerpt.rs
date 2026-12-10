//! Source references are validated offline; excerpt text remains caller supplied.
use super::{RenderRequest, invalid, text::Fonts};
use crate::{model::Source, session::Analysis};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Excerpt {
    pub evidence_id: String,
    pub revision: Revision,
    pub start_line: usize,
    pub text: String,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Revision {
    Before,
    After,
}
impl Revision {
    pub fn label(self) -> &'static str {
        match self {
            Self::Before => "before",
            Self::After => "after",
        }
    }
}
#[derive(Clone, Debug, Serialize)]
pub(super) struct Citation {
    pub key: String,
    pub label: String,
    pub evidence_id: String,
    pub revision: Revision,
    pub path: String,
    pub start_line: usize,
    pub end_line: usize,
    pub source_url: String,
    pub text_verified: bool,
}
impl Citation {
    pub fn describe(&self, text: &str) -> String {
        format!(
            "{}: Agent-supplied excerpt, {} {}:{}–{}: {}",
            self.label,
            self.revision.label(),
            self.path,
            self.start_line,
            self.end_line,
            text
        )
    }
}

pub(super) fn citations(a: &Analysis, r: &RenderRequest) -> Result<BTreeMap<String, Citation>> {
    let mut citations = BTreeMap::new();
    for node in &r.nodes {
        let Some(excerpt) = &node.excerpt else {
            continue;
        };
        let normalized = excerpt.text.replace("\r\n", "\n");
        if excerpt.text.len() > 4000
            || normalized.trim().is_empty()
            || normalized
                .chars()
                .any(|c| c.is_control() && c != '\n' && c != '\t')
        {
            return Err(invalid(
                "Excerpts require nonempty text of at most 4000 bytes, with only tabs and line breaks as controls",
            ));
        }
        let evidence = a
            .graph
            .detail
            .nodes
            .iter()
            .find(|e| e.id == excerpt.evidence_id)
            .ok_or_else(|| invalid("Excerpt evidence_id must identify captured source evidence"))?;
        let (source, sha) = match excerpt.revision {
            Revision::Before => (evidence.before.as_ref(), &a.provenance.merge_base_sha),
            Revision::After => (evidence.after.as_ref(), &a.provenance.head_sha),
        };
        let Source {
            path,
            line,
            end_line,
        } = &source
            .ok_or_else(|| invalid("Excerpt revision is unavailable for this evidence"))?
            .source;
        let count = normalized.split_terminator('\n').count();
        let last = excerpt
            .start_line
            .checked_add(count - 1)
            .ok_or_else(|| invalid("Excerpt line range overflows"))?;
        if excerpt.start_line < *line || last > *end_line {
            return Err(invalid(
                "Excerpt range must lie within the cited evidence's source range",
            ));
        }
        let encoded = path
            .bytes()
            .map(|b| {
                if b.is_ascii_alphanumeric() || b"-._~/".contains(&b) {
                    char::from(b).to_string()
                } else {
                    format!("%{b:02X}")
                }
            })
            .collect::<String>();
        let key = format!("S{}", citations.len() + 1);
        citations.insert(
            node.id.clone(),
            Citation {
                key,
                label: String::new(),
                evidence_id: excerpt.evidence_id.clone(),
                revision: excerpt.revision,
                path: path.clone(),
                start_line: excerpt.start_line,
                end_line: last,
                source_url: format!(
                    "https://github.com/{}/blob/{sha}/{encoded}#L{}-L{last}",
                    a.provenance.repository, excerpt.start_line
                ),
                text_verified: false,
            },
        );
    }
    let paths = citations
        .values()
        .map(|c| c.path.clone())
        .collect::<BTreeSet<_>>();
    for citation in citations.values_mut() {
        let path = shortest_path(&citation.path, &paths);
        citation.label = if citation.start_line == citation.end_line {
            format!("{path}:{}", citation.start_line)
        } else {
            format!("{path}:{}–{}", citation.start_line, citation.end_line)
        };
    }
    let mut targets = BTreeMap::<String, BTreeSet<String>>::new();
    for citation in citations.values() {
        targets
            .entry(citation.label.clone())
            .or_default()
            .insert(citation.source_url.clone());
    }
    for citation in citations.values_mut() {
        if targets[&citation.label].len() > 1 {
            citation.label = format!("{} ({})", citation.label, citation.revision.label());
        }
    }
    Ok(citations)
}

fn shortest_path(path: &str, paths: &BTreeSet<String>) -> String {
    let parts = path.split('/').collect::<Vec<_>>();
    for count in 1..=parts.len() {
        let suffix = parts[parts.len() - count..].join("/");
        if !paths.iter().any(|other| {
            other != path && (other == &suffix || other.ends_with(&format!("/{suffix}")))
        }) {
            return suffix;
        }
    }
    format!("./{path}")
}

#[derive(Clone, Debug, Serialize)]
pub(super) struct DisplayLine {
    pub text: String,
    pub source_line: usize,
    pub continuation: bool,
    pub width: f64,
    pub highlights: Vec<super::highlight::Span>,
}

pub(super) fn display(
    text: &str,
    start_line: usize,
    width: f64,
    fonts: &Fonts,
) -> Result<Vec<DisplayLine>> {
    let normalized = text.replace("\r\n", "\n");
    let space = fonts.measure_code(" ")?;
    let mut expanded = Vec::new();
    for line in normalized.split_terminator('\n') {
        let mut result = String::new();
        let mut advance = 0.;
        for (i, part) in line.split('\t').enumerate() {
            if i > 0 {
                let column = (advance / space).round() as usize;
                let spaces = 4 - column % 4;
                result.push_str(&" ".repeat(spaces));
                advance += spaces as f64 * space;
            }
            if !part.is_empty() {
                advance += if i == 0 {
                    fonts.measure_code(part)?
                } else {
                    // rationale(shaping): Retain the preceding space so combining marks do not acquire a dotted-circle advance.
                    fonts.measure_code(&format!(" {part}"))? - space
                };
            }
            result.push_str(part);
        }
        expanded.push(result);
    }
    let indent = expanded
        .iter()
        .filter(|l| !l.trim().is_empty())
        .map(|l| l.bytes().take_while(|&b| b == b' ').count())
        .min()
        .unwrap_or(0);
    let mut result = Vec::new();
    for (index, line) in expanded.iter().enumerate() {
        let text = &line[indent.min(line.bytes().take_while(|&b| b == b' ').count())..];
        if text.is_empty() {
            result.push(DisplayLine {
                text: String::new(),
                source_line: start_line + index,
                continuation: false,
                width: 0.,
                highlights: Vec::new(),
            });
            continue;
        }
        let boundaries = fonts.code_boundaries(text)?;
        let mut start = 0;
        while start < text.len() {
            let continuation = start > 0;
            let available = width - if continuation { 12. } else { 0. };
            let mut end = start;
            for &next in boundaries.iter().filter(|&&b| b > start) {
                if fonts.measure_code(&text[start..next])? > available + 0.001 {
                    break;
                }
                end = next;
            }
            if end == start {
                return Err(invalid("An excerpt glyph cannot fit at readable size"));
            }
            // rationale(wrapping): Prefer call and argument boundaries over splitting identifiers.
            if end < text.len()
                && let Some((at, ch)) = text[start..end].char_indices().rev().find(|(i, c)| {
                    (c.is_whitespace() || matches!(c, '(' | ','))
                        && !text[start..start + *i].trim().is_empty()
                        && boundaries
                            .binary_search(&(start + *i + c.len_utf8()))
                            .is_ok()
                })
            {
                end = start + at + ch.len_utf8();
            }
            result.push(DisplayLine {
                text: text[start..end].to_owned(),
                source_line: start_line + index,
                continuation,
                width: fonts.measure_code(&text[start..end])?,
                highlights: Vec::new(),
            });
            start = end;
        }
    }
    Ok(result)
}

pub(super) fn colorize(lines: &mut [DisplayLine], path: &str) -> Result<Option<&'static str>> {
    let mut text = String::new();
    let mut offsets = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        if index > 0 && !line.continuation {
            text.push('\n');
        }
        offsets.push(text.len());
        text.push_str(&line.text);
    }
    let highlighted = super::highlight::source(path, &text)?;
    for (line, offset) in lines.iter_mut().zip(offsets) {
        line.highlights = highlighted
            .spans
            .iter()
            .filter_map(|span| {
                let start = span.start.max(offset);
                let end = span.end.min(offset + line.text.len());
                (start < end).then(|| super::highlight::Span {
                    start: start - offset,
                    end: end - offset,
                    kind: span.kind,
                    color: span.color,
                })
            })
            .collect();
    }
    Ok(highlighted.language)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn paths_use_the_shortest_unambiguous_suffix() {
        let paths = [
            "src/client/Fetch.rs",
            "tests/server/Fetch.rs",
            "Fetch.rs",
            "src/types.rs",
            "lib/types.rs",
        ]
        .map(String::from)
        .into_iter()
        .collect();
        for (path, expected) in [
            ("src/client/Fetch.rs", "client/Fetch.rs"),
            ("tests/server/Fetch.rs", "server/Fetch.rs"),
            ("Fetch.rs", "./Fetch.rs"),
            ("src/types.rs", "src/types.rs"),
            ("lib/types.rs", "lib/types.rs"),
        ] {
            assert_eq!(shortest_path(path, &paths), expected);
        }
    }
}
