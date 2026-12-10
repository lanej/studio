//! Conservative structural correspondence, followed by a declaration-level review view.
use crate::model::*;
use std::collections::{BTreeMap, BTreeSet, VecDeque};

fn declaration(n: &Node) -> bool {
    declaration_kind(&n.kind)
}
pub(crate) fn declaration_kind(kind: &str) -> bool {
    matches!(kind, "function" | "module" | "class" | "interface" | "type")
}
pub(crate) fn traversable_relationship(kind: &str) -> bool {
    matches!(kind, "call" | "jsx-reference")
}
fn module(path: &str) -> String {
    let p = path.trim_end_matches(".py").replace('/', ".");
    p.strip_suffix(".__init__").unwrap_or(&p).to_string()
}
fn owner(owner: &str, renames: &BTreeMap<String, String>) -> String {
    let mut paths: Vec<_> = renames.iter().collect();
    paths.sort_by_key(|(p, _)| std::cmp::Reverse(p.len()));
    for (old, new) in paths {
        let (prefix, replacement, separator) = if old.ends_with(".py") && new.ends_with(".py") {
            (
                format!("python:{}", module(old)),
                format!("python:{}", module(new)),
                ".",
            )
        } else if old.ends_with(".go") && new.ends_with(".go") {
            (format!("go:{old}"), format!("go:{new}"), "::")
        } else if old.ends_with(".rs") && new.ends_with(".rs") {
            (format!("rust:{old}"), format!("rust:{new}"), "::")
        } else if [".ts", ".tsx", ".mts", ".cts"]
            .iter()
            .any(|extension| old.ends_with(extension))
            && [".ts", ".tsx", ".mts", ".cts"]
                .iter()
                .any(|extension| new.ends_with(extension))
        {
            (
                format!("typescript:{old}"),
                format!("typescript:{new}"),
                "::",
            )
        } else {
            continue;
        };
        if owner == prefix || owner.starts_with(&(prefix.clone() + separator)) {
            return replacement + &owner[prefix.len()..];
        }
    }
    owner.into()
}
fn pair<F: Fn(&Node, bool) -> (String, String, String)>(
    before: &Graph,
    after: &Graph,
    left: &[usize],
    right: &[usize],
    mapping: &mut BTreeMap<usize, usize>,
    used: &mut BTreeSet<usize>,
    key: F,
) {
    let mut a: BTreeMap<_, Vec<usize>> = BTreeMap::new();
    let mut b: BTreeMap<_, Vec<usize>> = BTreeMap::new();
    for &i in left {
        if !mapping.contains_key(&i) {
            a.entry(key(&before.nodes[i], true)).or_default().push(i);
        }
    }
    for &i in right {
        if !used.contains(&i) {
            b.entry(key(&after.nodes[i], false)).or_default().push(i);
        }
    }
    for (k, v) in a {
        if v.len() == 1
            && let Some(w) = b.get(&k).filter(|w| w.len() == 1)
        {
            mapping.insert(v[0], w[0]);
            used.insert(w[0]);
        }
    }
}
fn children(g: &Graph) -> BTreeMap<Option<String>, Vec<usize>> {
    let mut result: BTreeMap<_, Vec<_>> = BTreeMap::new();
    for (i, n) in g.nodes.iter().enumerate() {
        result.entry(n.parent.clone()).or_default().push(i);
    }
    result
}
pub fn edge_id(source: &str, target: &str, kind: &str, label: &str) -> String {
    format!(
        "e{}",
        &digest(serde_json::to_vec(&(source, target, kind, label)).unwrap())[..16]
    )
}
type EdgeKey = (String, String, String, String);
fn edges(g: &Graph, ids: &BTreeMap<String, String>) -> BTreeMap<EdgeKey, Vec<Source>> {
    let mut result: BTreeMap<_, Vec<_>> = BTreeMap::new();
    for e in &g.edges {
        if let (Some(a), Some(b)) = (ids.get(&e.source), ids.get(&e.target)) {
            result
                .entry((a.clone(), b.clone(), e.kind.clone(), e.label.clone()))
                .or_default()
                .push(e.evidence.clone());
        }
    }
    result
}
pub fn compare(before: &Graph, after: &Graph, renames: &BTreeMap<String, String>) -> ReviewGraph {
    // An unavailable revision is unknown evidence, not an empty file. Exclude
    // both sides of its path correspondence so an omission cannot claim a
    // declaration was added/removed, or erase a call target on only one side.
    let mut blocked: BTreeSet<_> = before
        .omitted_paths
        .union(&after.omitted_paths)
        .cloned()
        .collect();
    loop {
        let previous = blocked.len();
        for (old, new) in renames {
            if blocked.contains(old) || blocked.contains(new) {
                blocked.extend([old.clone(), new.clone()]);
            }
        }
        if blocked.len() == previous {
            break;
        }
    }
    let available = |graph: &Graph| {
        let mut graph = graph.clone();
        graph.nodes.retain(|n| !blocked.contains(&n.source.path));
        let ids: BTreeSet<_> = graph.nodes.iter().map(|n| n.id.clone()).collect();
        graph.edges.retain(|e| {
            ids.contains(&e.source)
                && ids.contains(&e.target)
                && !blocked.contains(&e.evidence.path)
        });
        graph
            .source_hashes
            .retain(|path, _| !blocked.contains(path));
        graph
    };
    let available_before = available(before);
    let available_after = available(after);
    let before = &available_before;
    let after = &available_after;
    let mut mapping = BTreeMap::new();
    let mut used = BTreeSet::new();
    let ca = children(before);
    let cb = children(after);
    for (path, hash) in &before.source_hashes {
        let target = renames.get(path).unwrap_or(path);
        if after.source_hashes.get(target) != Some(hash) {
            continue;
        }
        let a: Vec<_> = before
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| &n.source.path == path)
            .collect();
        let b: Vec<_> = after
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| &n.source.path == target)
            .collect();
        if a.len() == b.len()
            && a.iter()
                .zip(&b)
                .all(|((_, a), (_, b))| a.kind == b.kind && a.fingerprint == b.fingerprint)
        {
            for ((i, _), (j, _)) in a.into_iter().zip(b) {
                mapping.insert(i, j);
                used.insert(j);
            }
        }
    }
    let exact: BTreeSet<_> = mapping.keys().copied().collect();
    pair(
        before,
        after,
        ca.get(&None).map(Vec::as_slice).unwrap_or(&[]),
        cb.get(&None).map(Vec::as_slice).unwrap_or(&[]),
        &mut mapping,
        &mut used,
        |n, old| {
            (
                if old {
                    owner(&n.owner, renames)
                } else {
                    n.owner.clone()
                },
                n.kind.clone(),
                if declaration(n) {
                    String::new()
                } else {
                    n.fingerprint.clone()
                },
            )
        },
    );
    let mut queue: VecDeque<_> = mapping
        .iter()
        .filter(|(i, _)| !exact.contains(i))
        .map(|(&i, &j)| (i, j))
        .collect();
    while let Some((i, j)) = queue.pop_front() {
        let a = ca
            .get(&Some(before.nodes[i].id.clone()))
            .cloned()
            .unwrap_or_default();
        let b = cb
            .get(&Some(after.nodes[j].id.clone()))
            .cloned()
            .unwrap_or_default();
        let existing: BTreeSet<_> = a
            .iter()
            .filter(|i| mapping.contains_key(i))
            .copied()
            .collect();
        if declaration(&before.nodes[i])
            && before.nodes[i].fingerprint == after.nodes[j].fingerprint
        {
            let mut stack = vec![(a.clone(), b.clone())];
            while let Some((left, right)) = stack.pop() {
                if left.len() != right.len() {
                    continue;
                }
                for (x, y) in left.into_iter().zip(right) {
                    if before.nodes[x].kind == after.nodes[y].kind
                        && before.nodes[x].fingerprint == after.nodes[y].fingerprint
                        && !mapping.contains_key(&x)
                        && !used.contains(&y)
                    {
                        mapping.insert(x, y);
                        used.insert(y);
                        stack.push((
                            ca.get(&Some(before.nodes[x].id.clone()))
                                .cloned()
                                .unwrap_or_default(),
                            cb.get(&Some(after.nodes[y].id.clone()))
                                .cloned()
                                .unwrap_or_default(),
                        ));
                    }
                }
            }
        }
        pair(before, after, &a, &b, &mut mapping, &mut used, |n, _| {
            (n.kind.clone(), n.fingerprint.clone(), String::new())
        });
        pair(before, after, &a, &b, &mut mapping, &mut used, |n, _| {
            (n.kind.clone(), n.label.clone(), String::new())
        });
        for x in a {
            if !existing.contains(&x)
                && let Some(&y) = mapping.get(&x)
            {
                queue.push_back((x, y));
            }
        }
    }
    let mut nodes = Vec::new();
    let mut ia = BTreeMap::new();
    let mut ib = BTreeMap::new();
    for (i, n) in before.nodes.iter().enumerate() {
        let counterpart = mapping.get(&i).map(|&j| after.nodes[j].clone());
        let status = counterpart
            .as_ref()
            .map(|m| {
                if n.fingerprint == m.fingerprint {
                    Status::Retained
                } else {
                    Status::Changed
                }
            })
            .unwrap_or(Status::Removed);
        let id = format!("d{}", &digest(format!("before:{}", n.id))[..16]);
        ia.insert(n.id.clone(), id.clone());
        if let Some(m) = &counterpart {
            ib.insert(m.id.clone(), id.clone());
        }
        let display = counterpart.as_ref().unwrap_or(n);
        nodes.push(OverlayNode {
            id,
            kind: display.kind.clone(),
            label: display.label.clone(),
            owner: display.owner.clone(),
            status,
            before: Some(n.clone()),
            after: counterpart,
        });
    }
    for (j, n) in after.nodes.iter().enumerate() {
        if !used.contains(&j) {
            let id = format!("d{}", &digest(format!("after:{}", n.id))[..16]);
            ib.insert(n.id.clone(), id.clone());
            nodes.push(OverlayNode {
                id,
                kind: n.kind.clone(),
                label: n.label.clone(),
                owner: n.owner.clone(),
                status: Status::Added,
                before: None,
                after: Some(n.clone()),
            });
        }
    }
    let ea = edges(before, &ia);
    let eb = edges(after, &ib);
    let keys: BTreeSet<_> = ea.keys().chain(eb.keys()).cloned().collect();
    let all_edges: Vec<_> = keys
        .into_iter()
        .map(|(a, b, k, l)| {
            let key = (a.clone(), b.clone(), k.clone(), l.clone());
            OverlayEdge {
                id: edge_id(&a, &b, &k, &l),
                source: a,
                target: b,
                kind: k,
                label: l,
                status: match (ea.contains_key(&key), eb.contains_key(&key)) {
                    (true, true) => Status::Retained,
                    (true, false) => Status::Removed,
                    _ => Status::Added,
                },
                before: ea.get(&key).cloned().unwrap_or_default(),
                after: eb.get(&key).cloned().unwrap_or_default(),
                contributors: vec![],
            }
        })
        .collect();
    let mut original = BTreeMap::new();
    for n in &nodes {
        for (rev, value) in [(false, &n.before), (true, &n.after)] {
            if let Some(v) = value {
                original.insert((rev, v.id.clone()), n.id.clone());
            }
        }
    }
    let total = nodes.len();
    let detail = Detail {
        nodes,
        edges: all_edges,
    };
    let (compact, projected) = project(&detail, &original);
    let mut diagnostics = Vec::new();
    for (rev, g) in [("before", before), ("after", after)] {
        let mut ds = g.diagnostics.clone();
        ds.sort_by(|a, b| (&a.path, a.line, &a.message).cmp(&(&b.path, b.line, &b.message)));
        for mut d in ds {
            d.revision = Some(rev.into());
            diagnostics.push(d);
        }
    }
    let mut reference_context = Vec::new();
    for (revision, g) in [("before", before), ("after", after)] {
        let after = revision == "after";
        let mut facts = Vec::new();
        for fact in &g.references {
            if blocked.contains(&fact.source.path) {
                continue;
            }
            let Some(owner) = original.get(&(after, fact.owner.clone())) else {
                continue;
            };
            let mut fact = fact.clone();
            fact.id = format!("{}-{revision}", fact.id);
            fact.owner = owner.clone();
            fact.revision = revision.into();
            fact.candidates = fact
                .candidates
                .iter()
                .filter_map(|id| original.get(&(after, id.clone())).cloned())
                .collect();
            fact.supports = fact
                .supports
                .iter()
                .map(|id| format!("{id}-{revision}"))
                .collect();
            facts.push(fact);
        }
        let ids: BTreeSet<_> = facts.iter().map(|f| f.id.clone()).collect();
        for f in &mut facts {
            f.supports.retain(|id| ids.contains(id));
        }
        reference_context.extend(facts);
    }
    reference_context.sort_by(|a, b| a.id.cmp(&b.id));
    ReviewGraph {
        reference_context,
        view: "static-map".into(),
        coverage: Coverage {
            total_nodes: total,
            shown_nodes: compact.len(),
            omitted_context_nodes: 0,
            collapsed_detail_nodes: detail.nodes.len() - compact.len(),
        },
        nodes: compact,
        edges: projected,
        diagnostics,
        detail,
    }
}
fn project(
    detail: &Detail,
    original: &BTreeMap<(bool, String), String>,
) -> (Vec<OverlayNode>, Vec<OverlayEdge>) {
    let nodes: BTreeMap<_, _> = detail.nodes.iter().map(|n| (n.id.clone(), n)).collect();
    let declaration_id = |id: &str, rev: bool| -> Option<String> {
        let mut id = id.to_string();
        let mut seen = BTreeSet::new();
        while seen.insert(id.clone()) {
            let n = nodes.get(&id)?;
            let v = if rev {
                n.after.as_ref()
            } else {
                n.before.as_ref()
            }?;
            if declaration(v) {
                return Some(id);
            }
            id = original.get(&(rev, v.parent.clone()?))?.clone();
        }
        None
    };
    let mut grouped: BTreeMap<EdgeKey, OverlayEdge> = BTreeMap::new();
    for e in &detail.edges {
        if !traversable_relationship(&e.kind) {
            continue;
        }
        for (rev, evidence) in [(false, &e.before), (true, &e.after)] {
            if evidence.is_empty() {
                continue;
            }
            if let (Some(a), Some(b)) = (
                declaration_id(&e.source, rev),
                declaration_id(&e.target, rev),
            ) {
                let entry = grouped
                    .entry((a.clone(), b.clone(), e.kind.clone(), e.label.clone()))
                    .or_insert(OverlayEdge {
                        id: edge_id(&a, &b, &e.kind, &e.label),
                        source: a,
                        target: b,
                        kind: e.kind.clone(),
                        label: e.label.clone(),
                        status: Status::Retained,
                        before: vec![],
                        after: vec![],
                        contributors: vec![],
                    });
                if rev {
                    entry.after.extend(evidence.clone())
                } else {
                    entry.before.extend(evidence.clone())
                }
                if !entry.contributors.contains(&e.source) {
                    entry.contributors.push(e.source.clone());
                }
            }
        }
    }
    let mut selected: BTreeSet<_> = detail
        .nodes
        .iter()
        .filter(|n| [&n.before, &n.after].into_iter().flatten().any(declaration))
        .map(|n| n.id.clone())
        .collect();
    let mut result = Vec::new();
    for (_, mut e) in grouped {
        e.contributors.sort();
        e.status = if e.before.is_empty() {
            Status::Added
        } else if e.after.is_empty() {
            Status::Removed
        } else if e
            .contributors
            .iter()
            .any(|n| nodes[n].status != Status::Retained)
        {
            Status::Changed
        } else {
            Status::Retained
        };
        selected.extend([e.source.clone(), e.target.clone()]);
        result.push(e);
    }
    let compact = detail
        .nodes
        .iter()
        .filter(|n| selected.contains(&n.id))
        .cloned()
        .collect();
    (compact, result)
}
