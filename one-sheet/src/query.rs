//! Stateless queries over a captured analysis and its static declaration relationships.
use crate::{
    compare::{declaration_kind, edge_id, traversable_relationship},
    error::{detailed, failure},
    model::*,
    session::Analysis,
};
use anyhow::Result;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

/// Query projections do not change the captured graph or its evidence IDs.
fn compact_node(n: &OverlayNode) -> Value {
    json!({"id":n.id,"kind":n.kind,"label":n.label,"owner":n.owner,"status":n.status,
        "before":n.before.as_ref().map(|n| &n.source),
        "after":n.after.as_ref().map(|n| &n.source)})
}
fn compact_edge(e: &OverlayEdge) -> Value {
    json!({"id":e.id,"source":e.source,"target":e.target,"kind":e.kind,
        "label":e.label,"status":e.status,"before":e.before,"after":e.after})
}

#[derive(Debug, Default)]
pub struct MapOptions {
    pub path: Option<String>,
    pub symbol: Option<String>,
    pub status: Option<Status>,
    pub verbose: bool,
}

/// Exact constraints must match together in at least one revision (including renames).
fn matches_node(
    n: &OverlayNode,
    path: Option<&str>,
    symbol: Option<&str>,
    owner: Option<&str>,
) -> bool {
    [&n.before, &n.after].into_iter().flatten().any(|v| {
        path.is_none_or(|p| v.source.path == p)
            && symbol.is_none_or(|s| v.label == s)
            && owner.is_none_or(|o| v.owner == o)
    })
}

fn interaction_status(node: &OverlayNode) -> Option<Status> {
    match (
        node.before.as_ref().and_then(|n| n.http.as_ref()),
        node.after.as_ref().and_then(|n| n.http.as_ref()),
    ) {
        (None, None) => None,
        (None, Some(_)) => Some(Status::Added),
        (Some(_), None) => Some(Status::Removed),
        (Some(before), Some(after)) if before != after || node.status == Status::Changed => {
            Some(Status::Changed)
        }
        _ => Some(Status::Retained),
    }
}

pub fn map(
    analysis: &Analysis,
    kind: &str,
    offset: usize,
    limit: usize,
    options: MapOptions,
) -> Result<Value> {
    if limit == 0 || limit > 1000 {
        return Err(failure(
            "invalid_limit",
            "Map limit must be between 1 and 1000",
        ));
    }
    let eligible: BTreeSet<_> = analysis
        .graph
        .nodes
        .iter()
        .filter(|n| matches_node(n, options.path.as_deref(), options.symbol.as_deref(), None))
        .map(|n| n.id.as_str())
        .collect();
    let mut records: Vec<(String, Value)> = match kind {
        "nodes" => analysis
            .graph
            .nodes
            .iter()
            .filter(|n| {
                eligible.contains(n.id.as_str())
                    && options.status.is_none_or(|status| n.status == status)
            })
            .map(|n| {
                Ok((
                    n.id.clone(),
                    if options.verbose {
                        serde_json::to_value(n)?
                    } else {
                        compact_node(n)
                    },
                ))
            })
            .collect::<Result<_>>()?,
        "interactions" => {
            if analysis.schema_version < 4 {
                return Err(failure(
                    "interaction_evidence_unavailable",
                    "This capture predates HTTP detection; capture the PR again",
                ));
            }
            analysis.graph.detail.nodes.iter()
                .filter(|n| interaction_status(n).is_some())
                .filter(|n| matches_node(n, options.path.as_deref(), options.symbol.as_deref(), None)
                    && options.status.is_none_or(|status| interaction_status(n) == Some(status)))
                .map(|n| {
                    let revision = |node: Option<&Node>| node.and_then(|v| v.http.as_ref().map(|http| json!({"source":v.source,"http":http})));
                    (n.id.clone(), json!({"id":n.id,"kind":"http-candidate","label":n.label,"owner":n.owner,"status":interaction_status(n),
                        "before":revision(n.before.as_ref()),"after":revision(n.after.as_ref())}))
                }).collect()
        }
        "edges" => analysis
            .graph
            .edges
            .iter()
            .filter(|e| {
                (options.path.is_none() && options.symbol.is_none()
                    || eligible.contains(e.source.as_str())
                    || eligible.contains(e.target.as_str()))
                    && options.status.is_none_or(|status| e.status == status)
            })
            .map(|e| {
                Ok((
                    e.id.clone(),
                    if options.verbose {
                        serde_json::to_value(e)?
                    } else {
                        compact_edge(e)
                    },
                ))
            })
            .collect::<Result<_>>()?,
        _ => {
            return Err(failure(
                "invalid_kind",
                "Map kind must be nodes, edges, or interactions",
            ));
        }
    };
    records.sort_by(|a, b| a.0.cmp(&b.0));
    let total = records.len();
    let end = offset.saturating_add(limit).min(total);
    let next = (end < total).then_some(end);
    Ok(
        json!({"analysis_id":analysis.analysis_id,"kind":kind,"total":total,"offset":offset,"limit":limit,"next_offset":next,"records":records.into_iter().skip(offset).take(limit).map(|(_,v)|v).collect::<Vec<_>>(),"diagnostics":{"total":analysis.graph.diagnostics.len(),"before":analysis.graph.diagnostics.iter().filter(|d|d.revision.as_deref()==Some("before")).count(),"after":analysis.graph.diagnostics.iter().filter(|d|d.revision.as_deref()==Some("after")).count()}}),
    )
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    Callers,
    Callees,
    #[default]
    Both,
}
fn depth() -> usize {
    1
}
fn limit() -> usize {
    100
}
fn detail_limit() -> usize {
    200
}
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum Selection {
    Id(String),
    Selector(Selector),
}
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Selector {
    pub path: Option<String>,
    pub symbol: Option<String>,
    pub owner: Option<String>,
    #[serde(default)]
    pub offset: usize,
}

fn resolve<'a>(
    nodes: &BTreeMap<&'a str, &'a OverlayNode>,
    selections: &[Selection],
) -> Result<BTreeSet<&'a str>> {
    let mut result = BTreeSet::new();
    for selection in selections {
        match selection {
            Selection::Id(id) => {
                let Some(node) = nodes.get(id.as_str()) else {
                    return Err(detailed(
                        "unknown_ids",
                        "Focus IDs must identify declarations in this analysis",
                        json!({"unknown_ids":[id]}),
                    ));
                };
                result.insert(node.id.as_str());
            }
            Selection::Selector(selector) => {
                if selector.path.as_deref().is_none_or(str::is_empty)
                    && selector.symbol.as_deref().is_none_or(str::is_empty)
                {
                    return Err(failure(
                        "invalid_selector",
                        "A selector requires a nonempty path or symbol",
                    ));
                }
                let found: Vec<_> = nodes
                    .values()
                    .filter(|n| {
                        matches_node(
                            n,
                            selector.path.as_deref(),
                            selector.symbol.as_deref(),
                            selector.owner.as_deref(),
                        )
                    })
                    .collect();
                if found.is_empty() {
                    return Err(failure(
                        "unmatched_selector",
                        "No declarations match the selector; use map to discover paths and symbols",
                    ));
                }
                if selector.symbol.is_some() && found.len() > 1 {
                    let end = selector.offset.saturating_add(20).min(found.len());
                    return Err(detailed(
                        "ambiguous_selector",
                        "Qualify the symbol by path, owner, or an evidence ID",
                        json!({
                            "total":found.len(), "offset":selector.offset,"limit":20,
                            "next_offset":(end < found.len()).then_some(end),
                            "candidates":found.iter().skip(selector.offset).take(20).map(|n|compact_node(n)).collect::<Vec<_>>()
                        }),
                    ));
                }
                result.extend(found.into_iter().map(|n| n.id.as_str()));
            }
        }
    }
    Ok(result)
}

fn diagnostic_limit() -> usize {
    20
}
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FocusRequest {
    #[serde(default)]
    pub reference_offset: usize,
    #[serde(default = "diagnostic_limit")]
    pub reference_limit: usize,
    pub seeds: Vec<Selection>,
    #[serde(default)]
    pub include: Vec<Selection>,
    #[serde(default)]
    pub exclude: Vec<Selection>,
    #[serde(default)]
    pub direction: Direction,
    #[serde(default = "depth")]
    pub depth: usize,
    #[serde(default = "limit")]
    pub limit: usize,
    #[serde(default)]
    pub diagnostics_offset: usize,
    #[serde(default = "diagnostic_limit")]
    pub diagnostics_limit: usize,
    #[serde(default)]
    pub detail_offset: usize,
    #[serde(default = "detail_limit")]
    pub detail_limit: usize,
    #[serde(default)]
    pub detail_edge_offset: usize,
    #[serde(default = "detail_limit")]
    pub detail_edge_limit: usize,
}

pub fn focus(analysis: &Analysis, request: FocusRequest, verbose: bool) -> Result<Value> {
    let graph = &analysis.graph;
    if request.reference_limit == 0 || request.reference_limit > 1000 {
        return Err(failure(
            "invalid_limit",
            "Reference limit must be between 1 and 1000",
        ));
    }
    if request.limit == 0 || request.limit > 1000 {
        return Err(failure(
            "invalid_limit",
            "Focus limit must be between 1 and 1000",
        ));
    }
    if request.detail_limit == 0 || request.detail_limit > 1000 {
        return Err(failure(
            "invalid_limit",
            "Detail limit must be between 1 and 1000",
        ));
    }
    if request.detail_edge_limit == 0 || request.detail_edge_limit > 1000 {
        return Err(failure(
            "invalid_limit",
            "Detail edge limit must be between 1 and 1000",
        ));
    }
    let nodes: BTreeMap<_, _> = graph.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let seeds = resolve(&nodes, &request.seeds)?;
    let included = resolve(&nodes, &request.include)?;
    let excluded = resolve(&nodes, &request.exclude)?;
    if request.diagnostics_limit == 0 || request.diagnostics_limit > 1000 {
        return Err(failure(
            "invalid_limit",
            "Diagnostics limit must be between 1 and 1000",
        ));
    }
    let forced: BTreeSet<_> = seeds.union(&included).copied().collect();
    let conflicts: BTreeSet<_> = excluded.intersection(&forced).copied().collect();
    if !conflicts.is_empty() {
        return Err(detailed(
            "conflicting_ids",
            "An excluded ID cannot also be a seed or include",
            json!({"conflicting_ids":conflicts}),
        ));
    }
    let mut adjacency: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for e in &graph.edges {
        if !traversable_relationship(&e.kind) {
            continue;
        }
        if !matches!(request.direction, Direction::Callers) {
            adjacency.entry(&e.source).or_default().insert(&e.target);
        }
        if !matches!(request.direction, Direction::Callees) {
            adjacency.entry(&e.target).or_default().insert(&e.source);
        }
    }
    let mut selected = seeds.clone();
    let mut queue: VecDeque<_> = seeds.iter().map(|id| (*id, 0usize)).collect();
    while let Some((id, distance)) = queue.pop_front() {
        if distance >= request.depth {
            continue;
        }
        for &next in adjacency.get(id).into_iter().flatten() {
            if !excluded.contains(next) && selected.insert(next) {
                queue.push_back((next, distance + 1));
            }
        }
    }
    selected.extend(included);
    if selected.len() > request.limit {
        return Err(detailed(
            "focus_too_large",
            "Narrow seeds, depth, or direction; exclude branches, or raise limit up to 1000",
            json!({"selected_nodes":selected.len(),"limit":request.limit,"total_nodes":nodes.len()}),
        ));
    }
    let mut callers = BTreeSet::new();
    let mut callees = BTreeSet::new();
    let mut crossing_edges = 0;
    for e in &graph.edges {
        if !traversable_relationship(&e.kind) {
            continue;
        }
        let a = selected.contains(e.source.as_str());
        let b = selected.contains(e.target.as_str());
        if a && !b {
            callees.insert(e.target.as_str());
            crossing_edges += 1;
        }
        if !a && b {
            callers.insert(e.source.as_str());
            crossing_edges += 1;
        }
    }
    let boundary = json!({"outside_callers":callers.len(),"outside_callees":callees.len(),"crossing_edges":crossing_edges});
    let reference_context = reference_page(
        analysis,
        &selected,
        &excluded,
        request.reference_offset,
        request.reference_limit,
    );
    if !verbose {
        let in_scope = |d: &Diagnostic, range: bool| {
            selected.iter().any(|id| {
                let n = nodes[id];
                [("before", &n.before), ("after", &n.after)]
                    .into_iter()
                    .any(|(revision, v)| {
                        v.as_ref().is_some_and(|v| {
                            d.revision.as_deref().is_none_or(|r| r == revision)
                                && d.path == v.source.path
                                && (!range
                                    || d.revision.is_some()
                                        && d.line >= v.source.line
                                        && d.line <= v.source.end_line)
                        })
                    })
            })
        };
        let mut diagnostics: Vec<_> = graph
            .diagnostics
            .iter()
            .filter(|d| in_scope(d, true))
            .collect();
        diagnostics.sort_by(|a, b| {
            (&a.revision, &a.path, a.line, &a.message).cmp(&(
                &b.revision,
                &b.path,
                b.line,
                &b.message,
            ))
        });
        let total = diagnostics.len();
        let in_files = graph
            .diagnostics
            .iter()
            .filter(|d| in_scope(d, false))
            .count();
        let end = request
            .diagnostics_offset
            .saturating_add(request.diagnostics_limit)
            .min(total);
        return Ok(
            json!({"analysis_id":analysis.analysis_id,"reference_context":reference_context,
            "nodes":selected.iter().map(|id| compact_node(nodes[id])).collect::<Vec<_>>(),
            "edges":graph.edges.iter().filter(|e| selected.contains(e.source.as_str()) && selected.contains(e.target.as_str())).map(compact_edge).collect::<Vec<_>>(),
            "diagnostics":{"total":total,"offset":request.diagnostics_offset,"limit":request.diagnostics_limit,
                "next_offset":(end < total).then_some(end),
                "records":diagnostics.into_iter().skip(request.diagnostics_offset).take(request.diagnostics_limit).collect::<Vec<_>>(),
                "elsewhere_in_selected_files":in_files-total,"analysis_total":graph.diagnostics.len()},
            "boundary":boundary,
            "limits":"Static evidence only. Boundary counts cover resolved relationships, not unresolved calls or runtime completeness. Diagnostics are located by declaration ranges, not semantic ownership; file-level diagnostics remain available with --verbose.",
            "counts":{"selected_nodes":selected.len(),"total_nodes":nodes.len()}}),
        );
    }
    let mut original = BTreeMap::new();
    for n in &graph.detail.nodes {
        for (revision, value) in [(false, &n.before), (true, &n.after)] {
            if let Some(value) = value {
                original.insert((revision, value.id.as_str()), n);
            }
        }
    }
    // Syntax evidence belongs to its nearest declaration ancestor in each revision.
    let owned = |node: &OverlayNode, revision: bool| {
        let mut current = Some(node);
        let mut seen = BTreeSet::new();
        while let Some(n) = current {
            if !seen.insert(n.id.as_str()) {
                break;
            }
            if declaration_kind(&n.kind) {
                return selected.contains(n.id.as_str());
            }
            let value = if revision { &n.after } else { &n.before };
            current = value
                .as_ref()
                .and_then(|n| n.parent.as_deref())
                .and_then(|id| original.get(&(revision, id)))
                .copied();
        }
        false
    };
    let mut detail_nodes: Vec<_> = graph
        .detail
        .nodes
        .iter()
        .filter(|n| owned(n, false) || owned(n, true))
        .collect();
    let mut paths = BTreeSet::new();
    for n in &detail_nodes {
        for n in [&n.before, &n.after].into_iter().flatten() {
            paths.insert(n.source.path.as_str());
        }
    }
    detail_nodes.sort_by(|a, b| a.id.cmp(&b.id));
    let detail_total = detail_nodes.len();
    let detail_end = request
        .detail_offset
        .saturating_add(request.detail_limit)
        .min(detail_total);
    let detail_next = (detail_end < detail_total).then_some(detail_end);
    let detail_ids: BTreeSet<_> = detail_nodes.iter().map(|n| n.id.as_str()).collect();
    let mut detail_edges: Vec<_> = graph
        .detail
        .edges
        .iter()
        .filter(|e| {
            detail_ids.contains(e.source.as_str()) && detail_ids.contains(e.target.as_str())
        })
        .collect();
    detail_edges.sort_by(|a, b| a.id.cmp(&b.id));
    let detail_edge_total = detail_edges.len();
    let detail_edge_end = request
        .detail_edge_offset
        .saturating_add(request.detail_edge_limit)
        .min(detail_edge_total);
    let detail_edge_next = (detail_edge_end < detail_edge_total).then_some(detail_edge_end);
    let detail_edges: Vec<_> = detail_edges
        .into_iter()
        .skip(request.detail_edge_offset)
        .take(request.detail_edge_limit)
        .collect();
    let detail_nodes: Vec<_> = detail_nodes
        .into_iter()
        .skip(request.detail_offset)
        .take(request.detail_limit)
        .collect();
    // Include all diagnostics on an empty selection so missing evidence remains visible.
    let diagnostics: Vec<_> = graph
        .diagnostics
        .iter()
        .filter(|d| selected.is_empty() || paths.contains(d.path.as_str()))
        .collect();
    Ok(
        json!({"analysis_id":analysis.analysis_id,"reference_context":reference_context,"nodes":selected.iter().map(|id| nodes[id]).collect::<Vec<_>>(),"edges":graph.edges.iter().filter(|e| selected.contains(e.source.as_str()) && selected.contains(e.target.as_str())).collect::<Vec<_>>(),"detail":{"total_nodes":detail_total,"offset":request.detail_offset,"limit":request.detail_limit,"next_offset":detail_next,"nodes":detail_nodes,"total_edges":detail_edge_total,"edge_offset":request.detail_edge_offset,"edge_limit":request.detail_edge_limit,"next_edge_offset":detail_edge_next,"edges":detail_edges},"diagnostics":diagnostics,"boundary":boundary,"counts":{"selected_nodes":selected.len(),"total_nodes":nodes.len()}}),
    )
}

fn reference_page(
    analysis: &Analysis,
    selected: &BTreeSet<&str>,
    excluded: &BTreeSet<&str>,
    offset: usize,
    limit: usize,
) -> Value {
    if analysis.schema_version < 5 {
        return json!({"available":false,"reason":"Reference context was not captured; recapture with schema 5 or later.","records":[],"total":0,"offset":offset,"limit":limit,"next_offset":null});
    }
    let facts = &analysis.graph.reference_context;
    let by_id: BTreeMap<_, _> = facts.iter().map(|f| (f.id.as_str(), f)).collect();
    let mut included: BTreeSet<_> = facts
        .iter()
        .filter(|f| selected.contains(f.owner.as_str()))
        .map(|f| f.id.as_str())
        .collect();
    // Two support hops expose an explicit pass/store/invocation handoff from either end.
    for _ in 0..2 {
        let support: Vec<_> = included
            .iter()
            .flat_map(|id| by_id[id].supports.iter().map(String::as_str))
            .filter(|id| !excluded.contains(by_id[id].owner.as_str()))
            .collect();
        included.extend(support);
    }
    let mut records: Vec<_> = facts
        .iter()
        .filter(|f| included.contains(f.id.as_str()) && !excluded.contains(f.owner.as_str()))
        .collect();
    records.sort_by_key(|f| {
        (
            !selected.contains(f.owner.as_str()),
            f.revision != "after",
            &f.source.path,
            f.source.line,
            &f.kind,
            &f.id,
        )
    });
    let total = records.len();
    let end = offset.saturating_add(limit).min(total);
    json!({"available":true,"records":records.into_iter().skip(offset).take(limit).collect::<Vec<_>>(),"total":total,"offset":offset,"limit":limit,"next_offset":(end<total).then_some(end)})
}

pub fn validate(analysis: &Analysis) -> Result<()> {
    let invalid = || {
        failure(
            "invalid_analysis",
            "Analysis graph contains inconsistent IDs, evidence, or coverage",
        )
    };
    let g = &analysis.graph;
    if g.view != "static-map" {
        return Err(invalid());
    }
    let mut ids = BTreeSet::new();
    let source_valid = |s: &Source, after: bool| {
        s.line > 0
            && s.end_line >= s.line
            && if after {
                analysis.source_paths.after.contains(&s.path)
            } else {
                analysis.source_paths.before.contains(&s.path)
            }
    };
    for n in &g.detail.nodes {
        if n.id.is_empty()
            || !ids.insert(n.id.as_str())
            || (n.before.is_none() && n.after.is_none())
        {
            return Err(invalid());
        }
        for (after, v) in [(false, &n.before), (true, &n.after)] {
            if let Some(v) = v
                && !source_valid(&v.source, after)
            {
                return Err(invalid());
            }
        }
        if !match n.status {
            Status::Added => n.before.is_none() && n.after.is_some(),
            Status::Removed => n.before.is_some() && n.after.is_none(),
            _ => n.before.is_some() && n.after.is_some(),
        } {
            return Err(invalid());
        }
    }
    let detail: BTreeMap<_, _> = g.detail.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    if analysis.schema_version < 5 && !g.reference_context.is_empty() {
        return Err(invalid());
    }
    let refs: BTreeMap<_, _> = g
        .reference_context
        .iter()
        .map(|f| (f.id.as_str(), f))
        .collect();
    if refs.len() != g.reference_context.len() {
        return Err(invalid());
    }
    for fact in &g.reference_context {
        let after = match fact.revision.as_str() {
            "before" => false,
            "after" => true,
            _ => return Err(invalid()),
        };
        let revision_node = |id: &str| {
            detail.get(id).and_then(|n| {
                if after {
                    n.after.as_ref()
                } else {
                    n.before.as_ref()
                }
            })
        };
        let Some(owner) = revision_node(&fact.owner) else {
            return Err(invalid());
        };
        if !declaration_kind(&owner.kind)
            || fact.id.is_empty()
            || fact.expression.is_empty()
            || !matches!(
                fact.kind.as_str(),
                "receiver_member"
                    | "receiver_binding"
                    | "callback_argument"
                    | "callback_invocation"
            )
            || !source_valid(&fact.source, after)
            || fact.source.path != owner.source.path
            || fact.source.line < owner.source.line
            || fact.source.end_line > owner.source.end_line
            || fact
                .candidates
                .iter()
                .any(|id| revision_node(id).is_none_or(|n| !declaration_kind(&n.kind)))
            || fact.supports.iter().any(|id| {
                refs.get(id.as_str())
                    .is_none_or(|r| r.revision != fact.revision)
            })
        {
            return Err(invalid());
        }
    }

    let mut shown = BTreeSet::new();
    for n in &g.nodes {
        if !shown.insert(n.id.as_str())
            || !detail.contains_key(n.id.as_str())
            || !declaration_kind(&n.kind)
            || serde_json::to_value(n)? != serde_json::to_value(detail[n.id.as_str()])?
        {
            return Err(invalid());
        }
    }
    if g.coverage.total_nodes != g.detail.nodes.len()
        || g.coverage.shown_nodes != g.nodes.len()
        || g.coverage.omitted_context_nodes != 0
        || g.coverage.collapsed_detail_nodes != g.detail.nodes.len().saturating_sub(g.nodes.len())
        || detail
            .values()
            .filter(|n| declaration_kind(&n.kind))
            .count()
            != shown.len()
    {
        return Err(invalid());
    }
    for (edges, endpoints) in [(&g.detail.edges, &ids), (&g.edges, &shown)] {
        let mut edge_ids = BTreeSet::new();
        for e in edges {
            if e.id != edge_id(&e.source, &e.target, &e.kind, &e.label)
                || !edge_ids.insert(&e.id)
                || !endpoints.contains(e.source.as_str())
                || !endpoints.contains(e.target.as_str())
                || (e.before.is_empty() && e.after.is_empty())
                || e.contributors.iter().any(|id| !ids.contains(id.as_str()))
            {
                return Err(invalid());
            }
            if e.before.iter().any(|s| !source_valid(s, false))
                || e.after.iter().any(|s| !source_valid(s, true))
            {
                return Err(invalid());
            }
            if !match e.status {
                Status::Added => e.before.is_empty() && !e.after.is_empty(),
                Status::Removed => !e.before.is_empty() && e.after.is_empty(),
                _ => !e.before.is_empty() && !e.after.is_empty(),
            } {
                return Err(invalid());
            }
        }
    }
    Ok(())
}
