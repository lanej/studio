use crate::{
    acquire, compare,
    error::failure,
    extract,
    model::{Acquired, Provenance, ReviewGraph, Status, digest},
    query,
};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::Path,
};

pub const SCHEMA_VERSION: u32 = 5;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct SourcePaths {
    pub before: BTreeSet<String>,
    pub after: BTreeSet<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct SourceHashes {
    pub before: BTreeMap<String, String>,
    pub after: BTreeMap<String, String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Analysis {
    pub schema_version: u32,
    pub analysis_id: String,
    pub provenance: Provenance,
    pub graph: ReviewGraph,
    pub source_paths: SourcePaths,
    pub source_hashes: SourceHashes,
}

fn identity(analysis: &Analysis) -> Result<String> {
    Ok(digest(serde_json::to_vec(&(
        analysis.schema_version,
        &analysis.provenance,
        &analysis.graph,
        &analysis.source_paths,
        &analysis.source_hashes,
    ))?))
}

pub fn create(acquired: Acquired) -> Result<Analysis> {
    let source_paths = SourcePaths {
        before: acquired.before.keys().cloned().collect(),
        after: acquired.after.keys().cloned().collect(),
    };
    let source_hashes = SourceHashes {
        before: acquired
            .before
            .iter()
            .map(|(path, text)| (path.clone(), digest(text)))
            .collect(),
        after: acquired
            .after
            .iter()
            .map(|(path, text)| (path.clone(), digest(text)))
            .collect(),
    };
    let mut before = extract::extract(&acquired.before);
    let mut after = extract::extract(&acquired.after);
    for diagnostic in &acquired.diagnostics {
        match diagnostic.revision.as_deref() {
            Some("before") => {
                before.omitted_paths.insert(diagnostic.path.clone());
            }
            Some("after") => {
                after.omitted_paths.insert(diagnostic.path.clone());
            }
            _ => {}
        }
    }
    let mut graph = compare::compare(&before, &after, &acquired.renames);
    graph.diagnostics.extend(acquired.diagnostics);
    let mut analysis = Analysis {
        schema_version: SCHEMA_VERSION,
        analysis_id: String::new(),
        provenance: acquired.provenance,
        graph,
        source_paths,
        source_hashes,
    };
    analysis.analysis_id = identity(&analysis)?;
    validate(&analysis)?;
    Ok(analysis)
}

fn validate(analysis: &Analysis) -> Result<()> {
    if !matches!(analysis.schema_version, 3 | 4 | SCHEMA_VERSION) {
        return Err(failure(
            "unsupported_schema",
            format!("Expected analysis schema 3, 4 or {SCHEMA_VERSION}; capture the PR again"),
        ));
    }
    let p = &analysis.provenance;
    let canonical = format!("https://github.com/{}/pull/{}", p.repository, p.number);
    if acquire::parse_pr(&p.url).ok() != Some((p.repository.clone(), p.number))
        || p.url != canonical
    {
        return Err(failure("invalid_analysis", "Invalid analysis PR identity"));
    }
    if [&p.base_sha, &p.head_sha, &p.merge_base_sha]
        .iter()
        .any(|sha| {
            sha.len() != 40
                || !sha
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
    {
        return Err(failure("invalid_analysis", "Invalid captured revision"));
    }
    for (paths, hashes) in [
        (
            &analysis.source_paths.before,
            &analysis.source_hashes.before,
        ),
        (&analysis.source_paths.after, &analysis.source_hashes.after),
    ] {
        if paths.len() != hashes.len() || paths.iter().any(|path| !hashes.contains_key(path)) {
            return Err(failure(
                "invalid_analysis",
                "Source index and hashes disagree",
            ));
        }
    }
    query::validate(analysis)?;
    if identity(analysis)? != analysis.analysis_id {
        return Err(failure(
            "invalid_analysis",
            "Analysis content differs from its captured identity; capture again",
        ));
    }
    Ok(())
}

pub fn save(analysis: &Analysis, directory: &Path) -> Result<()> {
    validate(analysis)?;
    let bytes = serde_json::to_vec(analysis)?;
    if bytes.len() >= 256_000_000 {
        return Err(failure(
            "analysis_too_large",
            "Analysis exceeds the 256 MB saved-analysis limit",
        ));
    }
    fs::create_dir_all(directory).context("Create analysis directory")?;
    let path = directory.join("analysis.json");
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|e| {
            failure(
                "analysis_exists",
                format!(
                    "Cannot create {}: {e}; choose a new output directory",
                    path.display()
                ),
            )
        })?;
    // A newly created file cannot overwrite another captured analysis. On failure,
    // remove only this incomplete file so a subsequent capture can retry safely.
    let write = (|| -> Result<()> {
        file.write_all(&bytes)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        Ok(())
    })();
    if write.is_err() {
        drop(file);
        let _ = fs::remove_file(path);
    }
    write.context("Write analysis")
}

pub fn load(directory: &Path) -> Result<Analysis> {
    let path = directory.join("analysis.json");
    let file = fs::File::open(&path).map_err(|e| {
        failure(
            "invalid_analysis",
            format!("Cannot read {}: {e}", path.display()),
        )
    })?;
    let mut bytes = Vec::new();
    file.take(256_000_001).read_to_end(&mut bytes)?;
    if bytes.len() > 256_000_000 {
        return Err(failure(
            "invalid_analysis",
            "Analysis exceeds the 256 MB read limit",
        ));
    }
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|e| failure("invalid_analysis", format!("Invalid analysis JSON: {e}")))?;
    if !matches!(
        value.get("schema_version").and_then(Value::as_u64),
        Some(3..=5)
    ) {
        return Err(failure(
            "unsupported_schema",
            format!("Expected analysis schema 3, 4 or {SCHEMA_VERSION}; capture the PR again"),
        ));
    }
    let analysis: Analysis = serde_json::from_value(value)
        .map_err(|e| failure("invalid_analysis", format!("Invalid analysis: {e}")))?;
    validate(&analysis)?;
    Ok(analysis)
}

pub fn overview(analysis: &Analysis) -> Value {
    let mut statuses = BTreeMap::from([
        ("added", 0usize),
        ("removed", 0),
        ("changed", 0),
        ("retained", 0),
    ]);
    for node in &analysis.graph.nodes {
        let key = match node.status {
            Status::Added => "added",
            Status::Removed => "removed",
            Status::Changed => "changed",
            Status::Retained => "retained",
        };
        *statuses.get_mut(key).expect("known status") += 1;
    }
    json!({
        "schema_version": analysis.schema_version, "analysis_id": analysis.analysis_id,
        "provenance": analysis.provenance,
        "counts": {"nodes": analysis.graph.nodes.len(), "edges": analysis.graph.edges.len(), "detail_nodes": analysis.graph.detail.nodes.len(), "diagnostics": analysis.graph.diagnostics.len()},
        "changes": statuses,
        "queries": {"map": "Page nodes or edges from this saved analysis", "focus": "Select evidence by seed, include, exclude, direction, and depth", "source": "Read a captured source excerpt", "render": "Render an agent-authored diagram specification", "style": "Get native diagram authoring guidance"},
        "presentation": {"format":"native-svg", "guidance_command":"one-sheet style"},
        "limits": "Static syntax evidence; unresolved relationships and omitted files are explicit diagnostics"
    })
}

pub fn source(
    analysis: &Analysis,
    revision: &str,
    path: &str,
    start_line: usize,
    line_count: usize,
) -> Result<Value> {
    if start_line == 0 || line_count == 0 || line_count > 400 {
        return Err(failure(
            "invalid_range",
            "Start line must be positive and line count between 1 and 400",
        ));
    }
    let (paths, hashes, sha) = match revision {
        "before" => (
            &analysis.source_paths.before,
            &analysis.source_hashes.before,
            &analysis.provenance.merge_base_sha,
        ),
        "after" => (
            &analysis.source_paths.after,
            &analysis.source_hashes.after,
            &analysis.provenance.head_sha,
        ),
        _ => {
            return Err(failure(
                "invalid_revision",
                "Revision must be before or after",
            ));
        }
    };
    if !paths.contains(path) {
        return Err(failure(
            "unknown_path",
            "Path was not readable source in this captured revision",
        ));
    }
    let text = acquire::cached_source(&analysis.provenance.repository, sha, path)
        .map_err(|e| failure("source_unavailable", format!("Cannot read captured source from the shared Git cache: {e:#}; capture again if the cache was removed")))?;
    if hashes.get(path) != Some(&digest(&text)) {
        return Err(failure(
            "source_mismatch",
            "Cached source does not match the captured analysis",
        ));
    }
    // Evidence retains its original line terminators. An empty indexed source
    // still has the extractor's line-1 module location.
    let lines: Vec<_> = if text.is_empty() {
        vec![""]
    } else {
        text.split_inclusive('\n').collect()
    };
    if start_line > lines.len() {
        return Err(failure(
            "invalid_range",
            format!("Start line exceeds the source's {} lines", lines.len()),
        ));
    }
    let end_line = start_line.saturating_add(line_count - 1).min(lines.len());
    let encoded: String = path
        .bytes()
        .map(|byte| {
            if byte.is_ascii_alphanumeric() || b"-._~/".contains(&byte) {
                char::from(byte).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect();
    Ok(
        json!({"analysis_id":analysis.analysis_id,"revision":revision,"sha":sha,"path":path,"start_line":start_line,"end_line":end_line,"total_lines":lines.len(),"next_start_line":(end_line<lines.len()).then_some(end_line+1),"text":lines[start_line-1..end_line].concat(),"source_url":format!("https://github.com/{}/blob/{sha}/{encoded}#L{start_line}-L{end_line}",analysis.provenance.repository)}),
    )
}
