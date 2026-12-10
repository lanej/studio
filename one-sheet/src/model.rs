use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

pub fn digest(value: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(value.as_ref()))
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Source {
    pub path: String,
    pub line: usize,
    pub end_line: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Diagnostic {
    pub path: String,
    pub line: usize,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Node {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub owner: String,
    pub source: Source,
    pub fingerprint: String,
    pub parent: Option<String>,
    pub symbol: Option<String>,
    pub target: Option<String>,
    pub resolution: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http: Option<HttpCandidate>,
}

/// Static call-site evidence, not a verified service identity or observed request.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct HttpCandidate {
    pub detector: String,
    pub method: Option<String>,
    pub destination: HttpDestination,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct HttpDestination {
    pub kind: DestinationKind,
    pub text: String,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum DestinationKind {
    Literal,
    Expression,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Edge {
    pub source: String,
    pub target: String,
    pub kind: String,
    pub label: String,
    pub evidence: Source,
}

/// Source-backed context; candidates never establish runtime dispatch.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReferenceContext {
    pub id: String,
    pub revision: String,
    pub owner: String,
    pub kind: String,
    pub expression: String,
    pub source: Source,
    pub candidates: Vec<String>,
    pub supports: Vec<String>,
    pub uncertainty: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct Graph {
    pub references: Vec<ReferenceContext>,
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
    pub diagnostics: Vec<Diagnostic>,
    pub source_hashes: BTreeMap<String, String>,
    pub omitted_paths: BTreeSet<String>,
}

impl Graph {
    pub fn node(
        &mut self,
        kind: &str,
        label: &str,
        owner: &str,
        source: Source,
        fingerprint: String,
        parent: Option<String>,
    ) -> String {
        let id = format!(
            "n{}",
            &digest(format!(
                "{}:{}:{kind}:{owner}:{}",
                source.path,
                source.line,
                self.nodes.len()
            ))[..16]
        );
        if let Some(ref parent) = parent {
            self.edges.push(Edge {
                source: parent.clone(),
                target: id.clone(),
                kind: "contains".into(),
                label: "contains".into(),
                evidence: source.clone(),
            });
        }
        self.nodes.push(Node {
            id: id.clone(),
            kind: kind.into(),
            label: label.into(),
            owner: owner.into(),
            source,
            fingerprint,
            parent,
            symbol: None,
            target: None,
            resolution: None,
            http: None,
        });
        id
    }

    pub fn warn(&mut self, path: &str, line: usize, message: impl Into<String>) {
        let item = Diagnostic {
            path: path.into(),
            line,
            message: message.into(),
            revision: None,
        };
        if !self.diagnostics.contains(&item) {
            self.diagnostics.push(item);
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Added,
    Removed,
    Changed,
    Retained,
}

impl std::fmt::Display for Status {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Added => "added",
            Self::Removed => "removed",
            Self::Changed => "changed",
            Self::Retained => "retained",
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OverlayNode {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub owner: String,
    pub status: Status,
    pub before: Option<Node>,
    pub after: Option<Node>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OverlayEdge {
    pub id: String,
    pub source: String,
    pub target: String,
    pub kind: String,
    pub label: String,
    pub status: Status,
    pub before: Vec<Source>,
    pub after: Vec<Source>,
    #[serde(default)]
    pub contributors: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Coverage {
    pub total_nodes: usize,
    pub shown_nodes: usize,
    pub omitted_context_nodes: usize,
    pub collapsed_detail_nodes: usize,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Detail {
    pub nodes: Vec<OverlayNode>,
    pub edges: Vec<OverlayEdge>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ReviewGraph {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reference_context: Vec<ReferenceContext>,
    pub view: String,
    pub nodes: Vec<OverlayNode>,
    pub edges: Vec<OverlayEdge>,
    pub diagnostics: Vec<Diagnostic>,
    pub detail: Detail,
    pub coverage: Coverage,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Provenance {
    pub url: String,
    pub title: String,
    pub repository: String,
    pub number: u64,
    pub base_sha: String,
    pub head_sha: String,
    pub merge_base_sha: String,
    pub include_tests: bool,
    pub changed_paths: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Document {
    pub schema_version: u32,
    pub provenance: Provenance,
    pub graph: ReviewGraph,
}

pub struct Acquired {
    pub provenance: Provenance,
    pub before: BTreeMap<String, String>,
    pub after: BTreeMap<String, String>,
    pub renames: BTreeMap<String, String>,
    pub diagnostics: Vec<Diagnostic>,
}
