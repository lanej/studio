//! Native rendering of an agent-authored explanation against captured evidence.
mod edge;
mod excerpt;
mod highlight;
mod icons;
mod inline;
mod layout;
pub mod text;

use crate::{error::failure, session::Analysis};
use anyhow::{Context, Result};
pub use excerpt::{Excerpt, Revision as ExcerptRevision};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    fs::{self, OpenOptions},
    io::Write,
    path::Path,
};
use text::Fonts;

/// Default export width for the measured desktop GitHub PR content column.
pub const DEFAULT_WIDTH: u32 = 782;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RenderRequest {
    pub version: u32,
    pub analysis_id: String,
    pub title: String,
    pub nodes: Vec<DiagramNode>,
    pub edges: Vec<DiagramEdge>,
    #[serde(default)]
    pub groups: Vec<DiagramGroup>,
}
impl RenderRequest {
    fn has_code(&self) -> bool {
        self.nodes.iter().any(|n| n.excerpt.is_some())
            || std::iter::once(self.title.as_str())
                .chain(
                    self.nodes
                        .iter()
                        .flat_map(|n| [n.title.as_str(), n.summary.as_str()]),
                )
                .chain(self.groups.iter().map(|g| g.title.as_str()))
                .chain(self.edges.iter().map(|e| e.label.as_str()))
                .any(inline::has_code)
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DiagramNode {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default, skip_serializing_if = "DiagramNodeKind::is_step")]
    pub kind: DiagramNodeKind,
    pub status: Option<DiagramStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<DiagramRole>,
    #[serde(default)]
    pub evidence_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub excerpt: Option<Excerpt>,
}
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DiagramNodeKind {
    #[default]
    Step,
    Participant,
}
impl DiagramNode {
    fn inline_evidence(&self) -> impl Iterator<Item = &String> {
        self.evidence_ids
            .iter()
            .chain(self.excerpt.as_ref().map(|excerpt| &excerpt.evidence_id))
    }
    fn effective_role(&self) -> DiagramRole {
        self.role
            .unwrap_or(if matches!(self.kind, DiagramNodeKind::Participant) {
                DiagramRole::ExternalService
            } else {
                DiagramRole::Logic
            })
    }
}
impl DiagramNodeKind {
    fn is_step(&self) -> bool {
        matches!(self, Self::Step)
    }
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DiagramRole {
    Logic,
    Decision,
    Database,
    ExternalService,
    Delay,
}
impl DiagramRole {
    fn label(self) -> &'static str {
        match self {
            Self::Logic => "Logic",
            Self::Decision => "Decision",
            Self::Database => "Database",
            Self::ExternalService => "External service",
            Self::Delay => "Delay",
        }
    }
    fn description(self, text: &str) -> String {
        if text.is_empty() {
            self.label().into()
        } else {
            format!("{}. {text}", self.label())
        }
    }
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DiagramStatus {
    Added,
    Removed,
    Changed,
    Context,
}
impl DiagramStatus {
    fn label(self) -> &'static str {
        match self {
            Self::Added => "added",
            Self::Removed => "removed",
            Self::Changed => "changed",
            Self::Context => "context",
        }
    }
    fn color(self) -> &'static str {
        match self {
            Self::Added => "#3fb950",
            Self::Removed => "#f85149",
            Self::Changed => "#d29922",
            Self::Context => "#8b949e",
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DiagramEdge {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<DiagramStatus>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub evidence_ids: Vec<String>,
    pub from: String,
    pub to: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub kind: Relationship,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<EdgeRole>,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EdgeRole {
    Flow,
    Branch,
    Retry,
    Reference,
}
impl DiagramEdge {
    fn display_label(&self) -> String {
        if !self.label.is_empty() {
            self.label.clone()
        } else if matches!(self.role, Some(EdgeRole::Flow)) || self.http_method.is_some() {
            String::new()
        } else {
            self.role
                .map(EdgeRole::label)
                .unwrap_or_else(|| self.kind.label())
                .to_owned()
        }
    }
    fn description_label(&self) -> String {
        let label = self.display_label();
        let label = self.http_method.as_ref().map_or_else(
            || label.clone(),
            |method| format!("{method} {label}").trim().to_owned(),
        );
        match self.status {
            Some(status) => format!("{}: {label}", status.label()),
            None => label,
        }
    }
}
impl EdgeRole {
    fn label(self) -> &'static str {
        match self {
            Self::Flow => "flow",
            Self::Branch => "branch",
            Self::Retry => "retry",
            Self::Reference => "reference",
        }
    }
}
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Relationship {
    Call,
    JsxReference,
    ContainsInvocation,
    #[default]
    Conceptual,
}
impl Relationship {
    fn label(self) -> &'static str {
        match self {
            Self::Call => "static call",
            Self::JsxReference => "JSX reference",
            Self::ContainsInvocation => "contains invocation",
            Self::Conceptual => "conceptual",
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DiagramGroup {
    pub id: String,
    pub title: String,
    pub node_ids: Vec<String>,
}
#[derive(Clone, Copy, Debug, clap::ValueEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RenderDirection {
    Auto,
    Lr,
    Td,
}
#[derive(Clone, Copy, Debug)]
pub struct RenderOptions {
    pub width: u32,
    pub direction: RenderDirection,
}

fn invalid(message: impl Into<String>) -> anyhow::Error {
    failure("invalid_diagram", message)
}
fn check_text(s: &str, max: usize, empty: bool) -> Result<()> {
    if (!empty && s.trim().is_empty())
        || s.len() > max
        || s.chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\t'))
    {
        return Err(invalid(format!(
            "Text must be {} and at most {max} bytes without control characters",
            if empty { "valid" } else { "nonempty" }
        )));
    }
    Ok(())
}
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}
fn validate(a: &Analysis, r: &RenderRequest, o: RenderOptions) -> Result<()> {
    if r.version != 1 {
        return Err(failure("unsupported_schema", "Expected diagram version 1"));
    }
    if r.analysis_id != a.analysis_id {
        return Err(failure(
            "analysis_mismatch",
            "Diagram analysis_id does not match the captured analysis",
        ));
    }
    if !(200..=1600).contains(&o.width) {
        return Err(invalid("Width must be between 200 and 1600 pixels"));
    }
    if r.nodes.is_empty() || r.nodes.len() > 100 || r.edges.len() > 300 || r.groups.len() > 20 {
        return Err(invalid(
            "Expected 1–100 nodes, at most 300 relationships and 20 flat groups",
        ));
    }
    check_text(&r.title, 500, false)?;
    let evidence: BTreeSet<_> = a.graph.detail.nodes.iter().map(|n| n.id.as_str()).collect();
    let mut ids = BTreeSet::new();
    for n in &r.nodes {
        if !valid_id(&n.id) || !ids.insert(n.id.as_str()) {
            return Err(invalid(
                "Node IDs must be unique ASCII letters, numbers, underscores or hyphens",
            ));
        }
        check_text(&n.title, 500, false)?;
        check_text(&n.summary, 4000, true)?;
        let mut refs = BTreeSet::new();
        for id in &n.evidence_ids {
            if !evidence.contains(id.as_str()) {
                return Err(failure("unknown_ids", format!("Unknown evidence ID: {id}")));
            }
            if !refs.insert(id) {
                return Err(invalid("Duplicate evidence reference"));
            }
        }
    }
    for e in &r.edges {
        if matches!(e.role, Some(EdgeRole::Branch)) && inline::plain(&e.label).trim().is_empty() {
            return Err(invalid("Branch edges require a meaningful outcome label"));
        }
        if !ids.contains(e.from.as_str()) || !ids.contains(e.to.as_str()) {
            return Err(invalid(
                "Relationship endpoints must refer to diagram nodes",
            ));
        }
        check_text(&e.label, 500, true)?;
        if let Some(method) = &e.http_method
            && (method.is_empty()
                || method.len() > 20
                || !method.bytes().all(|c| c.is_ascii_uppercase() || c == b'-'))
        {
            return Err(invalid(
                "HTTP methods must be 1–20 uppercase ASCII letters or hyphens",
            ));
        }
        let mut refs = BTreeSet::new();
        for id in &e.evidence_ids {
            if !evidence.contains(id.as_str()) {
                return Err(failure("unknown_ids", format!("Unknown evidence ID: {id}")));
            }
            if !refs.insert(id) {
                return Err(invalid("Duplicate evidence reference"));
            }
        }
    }
    let mut members = BTreeSet::new();
    let mut all_ids = ids.clone();
    for g in &r.groups {
        if !valid_id(&g.id) || !all_ids.insert(g.id.as_str()) || g.node_ids.is_empty() {
            return Err(invalid("Groups need a unique ID and nonempty membership"));
        }
        check_text(&g.title, 500, false)?;
        for id in &g.node_ids {
            if !ids.contains(id.as_str()) || !members.insert(id) {
                return Err(invalid(
                    "Each grouped node must exist and belong to at most one group",
                ));
            }
        }
    }
    Ok(())
}

pub fn render(
    analysis: &Analysis,
    request: RenderRequest,
    output: &Path,
    options: RenderOptions,
) -> Result<Value> {
    validate(analysis, &request, options)?;
    let citations = excerpt::citations(analysis, &request)?;
    let fonts = Fonts::new()?;
    let prepared = layout::choose(&request, &fonts, options, &citations)?;
    let svg = layout::svg(&request, &fonts, &prepared, analysis)?;
    let markdown = markdown(analysis, &request, &citations);
    let files = [
        ("diagram.svg", svg.into_bytes()),
        ("diagram.md", markdown.into_bytes()),
        ("diagram.json", serde_json::to_vec_pretty(&request)?),
        (
            "layout.json",
            serde_json::to_vec_pretty(&prepared.metadata(&request))?,
        ),
    ];
    if files
        .iter()
        .any(|(name, _)| output.join(name).symlink_metadata().is_ok())
    {
        return Err(failure(
            "output_exists",
            "Refusing to overwrite a diagram bundle",
        ));
    }
    fs::create_dir_all(output).context("Creating diagram output directory")?;
    let mut owned = Vec::new();
    let result = (|| -> Result<()> {
        for (name, bytes) in &files {
            let path = output.join(name);
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
                .map_err(|e| {
                    if e.kind() == std::io::ErrorKind::AlreadyExists {
                        failure("output_exists", "Refusing to overwrite a diagram bundle")
                    } else {
                        e.into()
                    }
                })?;
            owned.push(path);
            file.write_all(bytes)?;
            file.sync_all()?;
        }
        Ok(())
    })();
    if result.is_err() {
        for path in owned {
            let _ = fs::remove_file(path);
        }
    }
    result?;
    Ok(
        json!({"analysis_id":analysis.analysis_id,"direction":prepared.direction,"width":options.width,"height":prepared.height as u32,"outputs":{"svg":output.join("diagram.svg"),"markdown":output.join("diagram.md"),"request":output.join("diagram.json"),"layout":output.join("layout.json")}}),
    )
}
fn md(s: &str) -> String {
    md_plain(&inline::plain(s))
}
fn md_plain(s: &str) -> String {
    s.to_owned()
        .replace('\\', "\\\\")
        .replace('[', "\\[")
        .replace(']', "\\]")
        .replace(['\r', '\n'], " ")
        .replace('*', "\\*")
        .replace('_', "\\_")
        .replace('`', "\\`")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn markdown(
    a: &Analysis,
    r: &RenderRequest,
    citations: &std::collections::BTreeMap<String, excerpt::Citation>,
) -> String {
    let alt = std::iter::once(inline::plain(&r.title))
        .chain(r.nodes.iter().map(|n| {
            let title = n
                .role
                .map(|role| format!("{} ({})", inline::plain(&n.title), role.label()))
                .unwrap_or_else(|| inline::plain(&n.title));
            if n.summary.is_empty() {
                title
            } else {
                format!("{}: {}", title, inline::plain(&n.summary))
            }
        }))
        .chain(
            r.edges
                .iter()
                .filter(|e| {
                    e.status.is_some() || !e.evidence_ids.is_empty() || e.http_method.is_some()
                })
                .map(|e| {
                    format!(
                        "{} to {}: {}",
                        e.from,
                        e.to,
                        inline::plain(&e.description_label())
                    )
                }),
        )
        .chain(r.nodes.iter().filter_map(|n| {
            n.excerpt
                .as_ref()
                .map(|e| citations[&n.id].describe(&e.text))
        }))
        .chain(
            r.groups
                .iter()
                .filter(|g| inline::has_code(&g.title))
                .map(|g| format!("Group: {}", inline::plain(&g.title))),
        )
        .collect::<Vec<_>>()
        .join("; ");
    let mut out = format!("![{}](diagram.svg)\n\n", md_plain(&alt));
    let source_links = r
        .nodes
        .iter()
        .filter_map(|node| {
            citations
                .get(&node.id)
                .map(|citation| format!("[{}]({})", md_plain(&citation.label), citation.source_url))
        })
        .collect::<Vec<_>>();
    if !source_links.is_empty() {
        out += &format!("GitHub: {}\n\n", source_links.join(" · "));
    }
    if r.edges.iter().any(|e| e.role.is_some()) {
        out += "Solid arrows show authored flow, branches, and retries; dotted open arrows show references. Static evidence kinds remain in the SVG descriptions and layout metadata.\n\n";
    }
    if !citations.is_empty() {
        out += "Excerpt text is agent-supplied; source references and ranges are validated, not literal agreement with the source.\n\n";
    }
    let mut evidence = String::new();
    for (title, ids) in r
        .nodes
        .iter()
        .map(|n| (n.title.clone(), &n.evidence_ids))
        .chain(r.edges.iter().map(|e| {
            (
                format!("{} → {}: {}", e.from, e.to, e.description_label()),
                &e.evidence_ids,
            )
        }))
    {
        let mut links = Vec::new();
        let mut seen = BTreeSet::new();
        for id in ids {
            if let Some(e) = a.graph.detail.nodes.iter().find(|e| &e.id == id) {
                for (revision, node, sha) in [
                    ("before", e.before.as_ref(), &a.provenance.merge_base_sha),
                    ("after", e.after.as_ref(), &a.provenance.head_sha),
                ] {
                    if let Some(node) = node {
                        let s = &node.source;
                        let path = s
                            .path
                            .bytes()
                            .map(|b| {
                                if b.is_ascii_alphanumeric() || b"-._~/".contains(&b) {
                                    char::from(b).to_string()
                                } else {
                                    format!("%{b:02X}")
                                }
                            })
                            .collect::<String>();
                        let url = format!(
                            "https://github.com/{}/blob/{sha}/{path}#L{}-L{}",
                            a.provenance.repository, s.line, s.end_line
                        );
                        if seen.insert(url.clone()) {
                            links.push(format!("[{revision}: {}:{}]({url})", md(&s.path), s.line));
                        }
                    }
                }
            }
        }
        if !links.is_empty() {
            evidence += &format!("- **{}** — {}\n", md(&title), links.join(" · "));
        }
    }
    if !evidence.is_empty() {
        if citations.is_empty() {
            out += &evidence;
        } else {
            out += &format!(
                "<details>\n<summary>Supporting source references</summary>\n\n{evidence}\n</details>\n"
            );
        }
    }
    out
}
pub(crate) fn xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}
