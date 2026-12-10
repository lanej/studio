use super::excerpt::{self, Citation, DisplayLine};
use super::{
    DiagramNodeKind, DiagramStatus, EdgeRole, Fonts, Relationship, RenderDirection, RenderOptions,
    RenderRequest, icons, invalid, xml,
};
use crate::error::failure;
use anyhow::Result;
use dagre::{
    Align, EdgeLabel, GraphLabel, LayoutOptions, NodeLabel, RankDir, Ranker,
    graph::{Graph, GraphOptions},
    layout,
};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
type Dag = Graph<NodeLabel, EdgeLabel>;
#[derive(Serialize, Clone)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}
impl Rect {
    fn overlaps(&self, b: &Self) -> bool {
        self.x + 0.5 < b.x + b.width
            && b.x + 0.5 < self.x + self.width
            && self.y + 0.5 < b.y + b.height
            && b.y + 0.5 < self.y + self.height
    }
    // Clip the segment against a slightly inset rectangle. Merely touching a
    // boundary is acceptable; passing through painted content is not.
    fn intersects_segment(&self, from: (f64, f64), to: (f64, f64)) -> bool {
        let mut enter: f64 = 0.;
        let mut leave: f64 = 1.;
        for (start, end, low, high) in [
            (from.0, to.0, self.x + 0.01, self.x + self.width - 0.01),
            (from.1, to.1, self.y + 0.01, self.y + self.height - 0.01),
        ] {
            let delta = end - start;
            if delta.abs() < 1e-9 {
                if start < low || start > high {
                    return false;
                }
            } else {
                let a = (low - start) / delta;
                let b = (high - start) / delta;
                enter = enter.max(a.min(b));
                leave = leave.min(a.max(b));
                if enter > leave {
                    return false;
                }
            }
        }
        enter <= leave
    }
    fn valid(&self, w: f64, h: f64) -> bool {
        [self.x, self.y, self.width, self.height]
            .iter()
            .all(|v| v.is_finite())
            && self.width >= 0.
            && self.height >= 0.
            && self.x >= -0.1
            && self.y >= -0.1
            && self.x + self.width <= w + 0.1
            && self.y + self.height <= h + 0.1
    }
}
struct Card {
    rect: Rect,
    title: Vec<String>,
    summary: Vec<String>,
    inline_status: bool,
    excerpt: Option<CodeBlock>,
}
struct CodeBlock {
    citation: Citation,
    badge_width: f64,
    badge_label: String,
    lines: Vec<DisplayLine>,
    language: Option<&'static str>,
    top: f64,
}
impl CodeBlock {
    const BADGE_HEIGHT: f64 = 20.;
    fn badge(&self, card: &Rect) -> Rect {
        Rect {
            x: card.x + 14.,
            y: card.y + self.top,
            width: self.badge_width,
            height: Self::BADGE_HEIGHT,
        }
    }
    fn panel(&self, card: &Rect) -> Rect {
        Rect {
            x: card.x + 14.,
            y: card.y + self.top + Self::BADGE_HEIGHT + 6.,
            width: card.width - 28.,
            height: self.lines.len() as f64 * 21. + 12.,
        }
    }
    fn height(&self) -> f64 {
        Self::BADGE_HEIGHT + 6. + self.lines.len() as f64 * 21. + 12.
    }
}
struct Candidate {
    width: f64,
    card_width: f64,
    direction: RenderDirection,
    ranker: Ranker,
    align: Option<Align>,
}
struct RoutedEdge {
    points: Vec<(f64, f64)>,
    label: super::edge::Label,
    rect: Option<Rect>,
}
pub(super) struct Prepared {
    cards: BTreeMap<String, Card>,
    groups: BTreeMap<String, Rect>,
    headers: BTreeMap<String, Card>,
    edges: Vec<RoutedEdge>,
    graph_width: f64,
    graph_height: f64,
    top: f64,
    pub height: f64,
    width: f64,
    pub direction: &'static str,
}
impl Prepared {
    pub fn metadata(&self, r: &RenderRequest) -> Value {
        let nodes = r
            .nodes
            .iter()
            .map(|n| {
                let c = &self.cards[&n.id];
                let b = &c.rect;
                let mut node = json!({"id":n.id,"x":b.x,"y":b.y,"width":b.width,"height":b.height});
                if matches!(n.kind, DiagramNodeKind::Participant) { node["kind"] = json!(n.kind); }
                {
                    let role = n.effective_role();
                    node["icon_role"] = json!(role);
                    if let Some(authored_role) = n.role { node["role"] = json!(authored_role); }
                    let y = b.y
                        + 12.
                        + if n.status.is_some() && !c.inline_status {
                            22.
                        } else {
                            0.
                        };
                    node["icon_bounds"] =
                        json!({"x":b.x+14.,"y":y,"width":icons::SIZE,"height":icons::SIZE});
                }
                if let Some(code)=&c.excerpt {
                    let panel=code.panel(b);
                    node["excerpt"]=json!({"source":code.citation,"language":code.language,"syntax_theme":"github-dark","badge_bounds":code.badge(b),"bounds":panel,"lines":code.lines.iter().enumerate().map(|(i,line)|json!({"source_line":line.source_line,"continuation":line.continuation,"text":line.text,"highlights":line.highlights,"width":line.width,"x":panel.x+6.+if line.continuation {12.} else {0.},"y":panel.y+6.+i as f64*21.,"height":21.})).collect::<Vec<_>>()});
                }
                node
            })
            .collect::<Vec<_>>();
        let groups = r.groups.iter().map(|g| {
            let b = &self.groups[&g.id];
            json!({"id":g.id,"x":b.x,"y":b.y,"width":b.width,"height":b.height,"header":self.headers[&g.id].rect,"header_font_size":16,"icon_bounds":{"x":self.headers[&g.id].rect.x+8.,"y":self.headers[&g.id].rect.y+6.,"width":16,"height":16}})
        }).collect::<Vec<_>>();
        let edges = r.edges.iter().zip(&self.edges).map(|(e,p)| {
            let mut edge = json!({"from":e.from,"to":e.to,"kind":e.kind,"label":e.label,"label_bounds":p.rect,"points":p.points.iter().map(|(x,y)|json!({"x":x,"y":y})).collect::<Vec<_>>()});
            if let Some(role) = e.role { edge["role"] = json!(role); }
            if let Some(method) = &e.http_method { edge["http_method"] = json!(method); }
            if let Some(b) = &p.rect && let Some(pill) = p.label.pill_metadata(b.x, b.y) { edge["http_pill"] = pill; }
            if let Some(status) = e.status { edge["status"] = json!(status); }
            if !e.evidence_ids.is_empty() { edge["evidence_ids"] = json!(e.evidence_ids); }
            edge
        }).collect::<Vec<_>>();
        let mut font =
            json!({"family":"Mona Sans","body_px":14,"body_line_height":21,"title_px":16});
        if r.has_code() {
            font["code_family"] = json!("Monaspace Neon Frozen");
        }
        json!({"version":1,"analysis_id":r.analysis_id,"direction":self.direction,"width":self.width as u32,"height":self.height as u32,"graph_width":self.graph_width,"graph_height":self.graph_height,"body_font_size":14,"edge_font_size":14,"graph_offset":{"x":(self.width-self.graph_width)/2.,"y":self.top},"font":font,"layout_engine":"dagre 0.1.1","nodes":nodes,"groups":groups,"edges":edges})
    }
}
pub(super) fn choose(
    r: &RenderRequest,
    f: &Fonts,
    o: RenderOptions,
    citations: &BTreeMap<String, Citation>,
) -> Result<Prepared> {
    let dirs: &[RenderDirection] = match o.direction {
        // Reserve LR for a small explanation. Larger stories should use the
        // vertical space available in GitHub's narrow description column.
        RenderDirection::Auto if !r.groups.is_empty() || r.nodes.len() > 4 || r.edges.len() > 4 => {
            &[RenderDirection::Td]
        }
        RenderDirection::Auto => &[RenderDirection::Lr, RenderDirection::Td],
        RenderDirection::Lr => &[RenderDirection::Lr],
        RenderDirection::Td => &[RenderDirection::Td],
    };
    // Never shrink body text: adapt card wrapping before asking for a smaller story.
    let max = (o.width as usize - 32).min(500);
    let mut last = None;
    for &direction in dirs {
        let mut best: Option<Prepared> = None;
        for (ranker, align) in [
            (Ranker::NetworkSimplex, None),
            (Ranker::NetworkSimplex, Some(Align::UL)),
            (Ranker::NetworkSimplex, Some(Align::UR)),
            (Ranker::LongestPath, None),
        ] {
            for width in (130..=max)
                .rev()
                .step_by(10)
                .chain(std::iter::once(130))
                .collect::<BTreeSet<_>>()
                .into_iter()
                .rev()
            {
                match prepare(
                    r,
                    f,
                    citations,
                    Candidate {
                        width: o.width as f64,
                        card_width: width as f64,
                        direction,
                        ranker,
                        align,
                    },
                ) {
                    Ok(p) if p.graph_width <= f64::from(o.width) - 8. => {
                        if best.as_ref().is_none_or(|old| p.height < old.height) {
                            best = Some(p);
                        }
                    }
                    Ok(_) => {}
                    Err(e) => {
                        if e.downcast_ref::<crate::error::QueryError>()
                            .is_some_and(|e| {
                                matches!(
                                    e.code.as_str(),
                                    "unsupported_glyph" | "unsupported_text_direction"
                                )
                            })
                        {
                            return Err(e);
                        }
                        last = Some(e);
                    }
                }
            }
        }
        if let Some(mut p) = best {
            for card in p.cards.values_mut() {
                if let Some(code) = &mut card.excerpt {
                    code.language = excerpt::colorize(&mut code.lines, &code.citation.path)?;
                }
            }
            return Ok(p);
        }
    }
    Err(failure(
        "diagram_too_wide",
        format!(
            "Diagram cannot fit at {} px with readable text and clear labels; use a smaller story or separate overview/detail diagrams{}",
            o.width,
            last.map(|e| format!(": {e}")).unwrap_or_default()
        ),
    ))
}
fn rectangle(graph: &Dag, id: &str) -> Result<Rect> {
    let n = graph
        .node(id)
        .ok_or_else(|| invalid("Missing layout node"))?;
    Ok(Rect {
        x: n.x.ok_or_else(|| invalid("Missing x"))? - n.width / 2.,
        y: n.y.ok_or_else(|| invalid("Missing y"))? - n.height / 2.,
        width: n.width,
        height: n.height,
    })
}
fn prepare(
    r: &RenderRequest,
    f: &Fonts,
    citations: &BTreeMap<String, Citation>,
    candidate: Candidate,
) -> Result<Prepared> {
    let Candidate {
        width,
        card_width,
        direction,
        ranker,
        align,
    } = candidate;
    let mut graph = Dag::with_options(GraphOptions {
        directed: true,
        multigraph: true,
        compound: !r.groups.is_empty(),
    });
    let mut cards = BTreeMap::new();
    let mut headers = BTreeMap::new();
    for g in &r.groups {
        graph.set_node(&g.id, Some(NodeLabel::default()));
    }
    for n in &r.nodes {
        let card_width = if matches!(n.kind, DiagramNodeKind::Participant) {
            card_width.min(240.)
        } else {
            card_width
        };
        let title_space = icons::TITLE_SPACE;
        let title = f.wrap(&n.title, card_width - 28. - title_space, 16., true)?;
        let summary = if n.summary.trim().is_empty() {
            vec![]
        } else {
            f.wrap(&n.summary, card_width - 28., 14., false)?
        };
        let inline_status = if let Some(status) = n.status {
            title.len() == 1
                && f.measure(&n.title, 16., true)? + f.measure(status.label(), 12., true)? + 12.
                    <= card_width - 28. - title_space
        } else {
            false
        };
        let base_height = 28.
            + title.len() as f64 * 21.
            + if summary.is_empty() {
                0.
            } else {
                7. + summary.len() as f64 * 21.
            }
            + if n.status.is_some() && !inline_status {
                22.
            } else {
                0.
            };
        let excerpt = n
            .excerpt
            .as_ref()
            .map(|e| -> Result<CodeBlock> {
                let citation = citations[&n.id].clone();
                let badge_label = citation.label.replace('`', "\\`");
                let badge_width = icons::SIZE + 6. + f.measure(&badge_label, 14., false)?;
                if badge_width > card_width - 28. {
                    return Err(invalid("Source link label cannot fit at readable size"));
                }
                let lines = excerpt::display(&e.text, e.start_line, card_width - 40., f)?;
                Ok(CodeBlock {
                    citation,
                    badge_width,
                    badge_label,
                    lines,
                    language: None,
                    top: base_height - 14.,
                })
            })
            .transpose()?;
        let height = base_height + excerpt.as_ref().map(CodeBlock::height).unwrap_or(0.);
        graph.set_node(
            &n.id,
            Some(NodeLabel {
                width: card_width,
                height,
                ..Default::default()
            }),
        );
        cards.insert(
            n.id.clone(),
            Card {
                rect: Rect {
                    x: 0.,
                    y: 0.,
                    width: card_width,
                    height,
                },
                title,
                summary,
                inline_status,
                excerpt,
            },
        );
    }
    for (i, g) in r.groups.iter().enumerate() {
        for id in &g.node_ids {
            graph.set_parent(id, Some(&g.id));
        }
        // A reserved layout node gives the group label real geometry, rather than painting over content.
        let id = format!("$header{i}");
        let title = f.wrap(&g.title, card_width - 16. - icons::TITLE_SPACE, 16., true)?;
        let height = title.len() as f64 * 21. + 8.;
        graph.set_node(
            &id,
            Some(NodeLabel {
                width: card_width,
                height,
                ..Default::default()
            }),
        );
        graph.set_parent(&id, Some(&g.id));
        // Reserve a header before each reachable component, including cycles,
        // without adding a long artificial edge to every group member.
        let members: BTreeSet<_> = g.node_ids.iter().map(String::as_str).collect();
        let ordered: Vec<_> = r
            .nodes
            .iter()
            .filter(|n| members.contains(n.id.as_str()))
            .map(|n| n.id.as_str())
            .collect();
        let mut candidates: Vec<_> = ordered
            .iter()
            .copied()
            .filter(|id| {
                !r.edges
                    .iter()
                    .any(|e| e.to == *id && members.contains(e.from.as_str()))
            })
            .collect();
        candidates.extend(ordered);
        let mut covered = BTreeSet::new();
        let mut entries = Vec::new();
        for candidate in candidates {
            if covered.contains(candidate) {
                continue;
            }
            entries.push(candidate);
            let mut pending = vec![candidate];
            while let Some(node) = pending.pop() {
                if !covered.insert(node) {
                    continue;
                }
                pending.extend(
                    r.edges
                        .iter()
                        .filter(|e| e.from == node && members.contains(e.to.as_str()))
                        .map(|e| e.to.as_str()),
                );
            }
        }
        for member in entries {
            graph.set_edge(
                &id,
                member,
                Some(EdgeLabel::default()),
                Some(&format!("$header{i}-{member}")),
            );
        }
        for (edge_index, edge) in
            r.edges.iter().enumerate().filter(|(_, edge)| {
                g.node_ids.contains(&edge.to) && !g.node_ids.contains(&edge.from)
            })
        {
            graph.set_edge(
                &edge.from,
                &id,
                Some(EdgeLabel {
                    weight: 2,
                    ..Default::default()
                }),
                Some(&format!("$entry{i}-{edge_index}")),
            );
        }
        headers.insert(
            g.id.clone(),
            Card {
                rect: Rect {
                    x: 0.,
                    y: 0.,
                    width: card_width,
                    height,
                },
                title,
                summary: vec![],
                inline_status: false,
                excerpt: None,
            },
        );
    }
    let mut labels = Vec::new();
    for (i, e) in r.edges.iter().enumerate() {
        let label = super::edge::Label::new(e, f, card_width)?;
        graph.set_edge(
            &e.from,
            &e.to,
            Some(EdgeLabel {
                width: label.width,
                height: label.height,
                labelpos: dagre::layout::types::LabelPos::Center,
                ..Default::default()
            }),
            Some(&i.to_string()),
        );
        labels.push(label);
    }
    // dagre is an upstream geometry engine; convert any invariant panic into an actionable request error.
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        layout(
            &mut graph,
            Some(LayoutOptions {
                rankdir: if matches!(direction, RenderDirection::Lr) {
                    RankDir::LR
                } else {
                    RankDir::TB
                },
                ranker,
                align,
                ranksep: 20.,
                nodesep: 16.,
                edgesep: 12.,
                marginx: 8.,
                marginy: 8.,
                ..Default::default()
            }),
        )
    }))
    .map_err(|_| invalid("Layout engine could not route this graph; simplify the story"))?;
    let gl = graph
        .graph_label::<GraphLabel>()
        .ok_or_else(|| invalid("Missing graph dimensions"))?;
    let (gw, gh) = (gl.width, gl.height);
    if ![gw, gh]
        .iter()
        .all(|v| v.is_finite() && *v > 0. && *v <= 100_000.)
    {
        return Err(invalid("Invalid graph dimensions"));
    }
    let mut occupied = Vec::new();
    for n in &r.nodes {
        let card = cards.get_mut(&n.id).unwrap();
        card.rect = rectangle(&graph, &n.id)?;
        occupied.push(card.rect.clone());
    }
    let mut groups = BTreeMap::new();
    for (i, g) in r.groups.iter().enumerate() {
        let rect = rectangle(&graph, &g.id)?;
        if !rect.valid(gw, gh) {
            return Err(invalid("Invalid group bounds"));
        }
        groups.insert(g.id.clone(), rect);
        let card = headers.get_mut(&g.id).unwrap();
        card.rect = rectangle(&graph, &format!("$header{i}"))?;
        if g.node_ids.iter().any(|id| {
            let member = &cards[id].rect;
            if matches!(direction, RenderDirection::Td) {
                member.y < card.rect.y + card.rect.height - 0.1
            } else {
                member.x < card.rect.x + card.rect.width - 0.1
            }
        }) {
            return Err(invalid("Group header must precede its members"));
        }
        occupied.push(card.rect.clone());
    }
    let mut edges = Vec::new();
    for (i, e) in r.edges.iter().enumerate() {
        let el = graph
            .edge(&e.from, &e.to, Some(&i.to_string()))
            .ok_or_else(|| invalid("Missing relationship layout"))?;
        let rect = if el.width > 0. && el.height > 0. {
            Some(Rect {
                x: el
                    .x
                    .ok_or_else(|| invalid("Missing relationship label x"))?
                    - el.width / 2.,
                y: el
                    .y
                    .ok_or_else(|| invalid("Missing relationship label y"))?
                    - el.height / 2.,
                width: el.width,
                height: el.height,
            })
        } else {
            None
        };
        if let Some(rect) = &rect {
            occupied.push(rect.clone());
        }
        let points = el.points.iter().map(|p| (p.x, p.y)).collect::<Vec<_>>();
        if points.len() < 2
            || points.iter().any(|(x, y)| {
                !x.is_finite() || !y.is_finite() || *x < 0. || *y < 0. || *x > gw || *y > gh
            })
        {
            return Err(invalid("Invalid relationship routing"));
        }
        edges.push(RoutedEdge {
            points,
            label: labels[i].clone(),
            rect,
        });
    }
    // Dagre can occasionally return a long segment crossing an unrelated
    // card. SVG paint order would hide that relationship behind the card.
    // Reject this candidate so choose() can try narrower cards or TD instead.
    for (edge, route) in r.edges.iter().zip(&edges) {
        for segment in route.points.windows(2) {
            let crosses_card = cards.iter().any(|(id, card)| {
                id != &edge.from
                    && id != &edge.to
                    && card.rect.intersects_segment(segment[0], segment[1])
            });
            let crosses_header = headers
                .values()
                .any(|header| header.rect.intersects_segment(segment[0], segment[1]));
            if crosses_card || crosses_header {
                return Err(invalid(
                    "Relationship crosses an unrelated card or group header; simplify the story",
                ));
            }
        }
    }
    for (i, a) in occupied.iter().enumerate() {
        if !a.valid(gw, gh) {
            return Err(invalid("Invalid content bounds"));
        }
        if occupied[i + 1..].iter().any(|b| a.overlaps(b)) {
            return Err(invalid("Content or labels overlap; simplify the story"));
        }
    }
    let top = 16.;
    Ok(Prepared {
        cards,
        groups,
        headers,
        edges,
        graph_width: gw,
        graph_height: gh,
        top,
        height: (top + gh + 16.).ceil(),
        width,
        direction: if matches!(direction, RenderDirection::Lr) {
            "lr"
        } else {
            "td"
        },
    })
}
pub(super) fn svg(
    r: &RenderRequest,
    f: &Fonts,
    p: &Prepared,
    analysis: &crate::session::Analysis,
) -> Result<String> {
    let mut out = format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{}\" height=\"{}\" viewBox=\"0 0 {} {}\" role=\"img\" aria-labelledby=\"diagram-title diagram-description\"><title id=\"diagram-title\">{}</title><desc id=\"diagram-description\">{}</desc><rect width=\"100%\" height=\"100%\" fill=\"#0d1117\"/><defs><marker id=\"arrow\" viewBox=\"0 0 10 10\" refX=\"9\" refY=\"5\" markerWidth=\"6\" markerHeight=\"6\" orient=\"auto\"><path d=\"M0 0L10 5L0 10z\" fill=\"#8b949e\"/></marker></defs>",
        p.width,
        p.height,
        p.width,
        p.height,
        xml(&super::inline::plain(&r.title)),
        xml(&r
            .nodes
            .iter()
            .map(|n| format!(
                "{}{}: {}",
                n.role
                    .map(|role| format!("{} ({})", super::inline::plain(&n.title), role.label()))
                    .unwrap_or_else(|| super::inline::plain(&n.title)),
                n.status
                    .map(|s| format!(" ({})", s.label()))
                    .unwrap_or_default(),
                super::inline::plain(&n.summary)
            ))
            .chain(r.nodes.iter().filter_map(|n| n.excerpt.as_ref().map(|e| {
                p.cards[&n.id]
                    .excerpt
                    .as_ref()
                    .expect("prepared excerpt")
                    .citation
                    .describe(&e.text)
            })))
            .chain(r.edges.iter().map(|e| {
                format!(
                    "{} to {}: {} ({})",
                    e.from,
                    e.to,
                    super::inline::plain(&e.description_label()),
                    e.role
                        .map(|role| format!("{}; {}", role.label(), e.kind.label()))
                        .unwrap_or_else(|| e.kind.label().into())
                )
            }))
            .chain(
                r.groups
                    .iter()
                    .filter(|g| super::inline::has_code(&g.title))
                    .map(|g| format!("Group: {}", super::inline::plain(&g.title)))
            )
            .collect::<Vec<_>>()
            .join("; "))
    );
    if r.edges
        .iter()
        .any(|e| matches!(e.role, Some(EdgeRole::Reference)))
    {
        out += "<defs><marker id=\"reference-arrow\" viewBox=\"0 0 10 10\" refX=\"9\" refY=\"5\" markerWidth=\"6\" markerHeight=\"6\" orient=\"auto\"><path d=\"M1 1L9 5L1 9\" fill=\"none\" stroke=\"#8b949e\" stroke-width=\"1.5\"/></marker></defs>";
    }
    for status in [
        DiagramStatus::Added,
        DiagramStatus::Removed,
        DiagramStatus::Changed,
        DiagramStatus::Context,
    ] {
        if r.edges
            .iter()
            .any(|edge| edge.status.is_some_and(|s| s.label() == status.label()))
        {
            out += &format!(
                "<defs><marker id=\"arrow-{}\" viewBox=\"0 0 10 10\" refX=\"9\" refY=\"5\" markerWidth=\"6\" markerHeight=\"6\" orient=\"auto\"><path d=\"M0 0L10 5L0 10z\" fill=\"{}\"/></marker><marker id=\"reference-arrow-{}\" viewBox=\"0 0 10 10\" refX=\"9\" refY=\"5\" markerWidth=\"6\" markerHeight=\"6\" orient=\"auto\"><path d=\"M1 1L9 5L1 9\" fill=\"none\" stroke=\"{}\" stroke-width=\"1.5\"/></marker></defs>",
                status.label(),
                status.color(),
                status.label(),
                status.color()
            );
        }
    }
    if r.has_code() {
        out += &format!(
            "<metadata id=\"code-font-license\">{}</metadata>",
            xml(include_str!("../../assets/fonts/MONASPACE-OFL.txt"))
        );
    }
    if !r.nodes.is_empty() {
        out += &format!(
            "<metadata id=\"icon-license\">{}</metadata>",
            xml(icons::LICENSE)
        );
    }
    out += &format!(
        "<g transform=\"translate({:.2},{:.2})\">",
        (p.width - p.graph_width) / 2.,
        p.top
    );
    for g in &r.groups {
        let b = &p.groups[&g.id];
        out += &format!(
            "<rect x=\"{:.2}\" y=\"{:.2}\" width=\"{:.2}\" height=\"{:.2}\" rx=\"9\" fill=\"#161b22\" stroke=\"#30363d\"/>",
            b.x, b.y, b.width, b.height
        );
    }
    for (e, route) in r.edges.iter().zip(&p.edges) {
        let points = route
            .points
            .iter()
            .map(|(x, y)| format!("{x:.2},{y:.2}"))
            .collect::<Vec<_>>()
            .join(" ");
        let dash = match e.role {
            Some(EdgeRole::Reference) => "stroke-dasharray=\"2 4\"",
            Some(_) => "",
            None => match e.kind {
                Relationship::Call => "",
                Relationship::JsxReference => "stroke-dasharray=\"7 3\"",
                Relationship::ContainsInvocation => "stroke-dasharray=\"2 3\"",
                Relationship::Conceptual => "stroke-dasharray=\"5 4\"",
            },
        };
        let marker = if matches!(e.role, Some(EdgeRole::Reference)) {
            "reference-arrow"
        } else {
            "arrow"
        };
        let marker = e.status.map_or_else(
            || marker.to_owned(),
            |status| format!("{marker}-{}", status.label()),
        );
        let color = e.status.map_or("#8b949e", DiagramStatus::color);
        let semantics = e
            .role
            .map(|role| format!("{}; {}", role.label(), e.kind.label()))
            .unwrap_or_else(|| e.kind.label().into());
        out += &format!(
            "<g><title>{}: {} → {}</title><polyline points=\"{points}\" fill=\"none\" stroke=\"{color}\" stroke-width=\"1.5\" {dash} marker-end=\"url(#{marker})\" stroke-linejoin=\"round\"/></g>",
            xml(&format!(
                "{semantics}; {}; source evidence: {}",
                e.description_label(),
                e.evidence_ids.join(", ")
            )),
            xml(&e.from),
            xml(&e.to)
        );
    }
    for g in &r.groups {
        let ids: Vec<_> = r
            .nodes
            .iter()
            .filter(|n| g.node_ids.contains(&n.id))
            .flat_map(|n| n.inline_evidence().cloned())
            .collect();
        let source = super::highlight::source_path(analysis, &ids);
        let h = &p.headers[&g.id];
        out += &format!(
            "<g data-group-header=\"{}\"><title>{}</title>",
            xml(&g.id),
            xml(&super::inline::plain(&g.title))
        );
        out += &format!(
            "<g data-group-icon=\"package\" aria-hidden=\"true\" transform=\"translate({:.2} {:.2})\" fill=\"#a2acb8\">{}</g>",
            h.rect.x + 8.,
            h.rect.y + 6.,
            icons::GROUP
        );
        for (i, line) in h.title.iter().enumerate() {
            out += &f.draw_with_source(
                line,
                (
                    h.rect.x + 8. + icons::TITLE_SPACE,
                    h.rect.y + 19. + i as f64 * 21.,
                ),
                16.,
                true,
                "#e6edf3",
                source.as_deref(),
            )?;
        }
        out += "</g>";
    }
    for n in &r.nodes {
        let ids: Vec<_> = n.inline_evidence().cloned().collect();
        let source = super::highlight::source_path(analysis, &ids);
        let c = &p.cards[&n.id];
        let b = &c.rect;
        let color = n.status.map(DiagramStatus::color).unwrap_or("#687382");
        let dash = if matches!(n.status, Some(DiagramStatus::Removed)) {
            "stroke-dasharray=\"5 3\""
        } else {
            ""
        };
        out += &format!(
            "<g data-node-id=\"{}\"><title>{}</title><desc>{}</desc><rect x=\"{:.2}\" y=\"{:.2}\" width=\"{:.2}\" height=\"{:.2}\" rx=\"7\" fill=\"#1c2128\" stroke=\"{color}\" stroke-width=\"1.5\" {dash}/>",
            xml(&n.id),
            xml(&super::inline::plain(&n.title)),
            xml(&{
                let mut description = n
                    .role
                    .map(|role| role.description(&super::inline::plain(&n.summary)))
                    .unwrap_or_else(|| super::inline::plain(&n.summary));
                if let (Some(e), Some(code)) = (&n.excerpt, &c.excerpt) {
                    description.push_str(&format!(". {}", code.citation.describe(&e.text)));
                }
                if matches!(n.kind, DiagramNodeKind::Participant) {
                    description = format!("External participant. {description}");
                }
                description
            }),
            b.x,
            b.y,
            b.width,
            b.height
        );
        let mut y = b.y + 25.;
        if let Some(status) = n.status {
            if c.inline_status {
                let status_width = f.measure(status.label(), 12., true)?;
                out += &f.draw(
                    status.label(),
                    b.x + b.width - 14. - status_width,
                    y,
                    12.,
                    true,
                    color,
                )?;
            } else {
                out += &f.draw(status.label(), b.x + 14., y - 3., 12., true, color)?;
                y += 22.;
            }
        }
        let title_space = {
            let role = n.effective_role();
            out += &format!(
                "<g data-role-icon=\"{}\" aria-hidden=\"true\" transform=\"translate({:.2} {:.2})\" color=\"#a2acb8\" fill=\"#a2acb8\">{}</g>",
                role.label(),
                b.x + 14.,
                y - 13.,
                icons::svg(role)
            );
            icons::TITLE_SPACE
        };
        for line in &c.title {
            out += &f.draw_with_source(
                line,
                (b.x + 14. + title_space, y),
                16.,
                true,
                "#e6edf3",
                source.as_deref(),
            )?;
            y += 21.;
        }
        if !c.summary.is_empty() {
            y += 7.;
        }
        for line in &c.summary {
            out += &f.draw_with_source(
                line,
                (b.x + 14., y),
                14.,
                false,
                "#a2acb8",
                source.as_deref(),
            )?;
            y += 21.;
        }
        if let Some(code) = &c.excerpt {
            let badge = code.badge(b);
            let label = format!(
                "GitHub: {} {}:{}–{}",
                code.citation.revision.label(),
                code.citation.path,
                code.citation.start_line,
                code.citation.end_line
            );
            out += &format!(
                "<a href=\"{}\" data-source-key=\"{}\" tabindex=\"0\" aria-label=\"{}\"><title>{}</title><rect x=\"{:.2}\" y=\"{:.2}\" width=\"{:.2}\" height=\"{:.2}\" fill=\"transparent\"/><g aria-hidden=\"true\" transform=\"translate({:.2} {:.2})\" fill=\"#a2acb8\">{}</g>",
                xml(&code.citation.source_url),
                code.citation.key,
                xml(&label),
                xml(&label),
                badge.x,
                badge.y,
                badge.width,
                badge.height,
                badge.x,
                badge.y + 2.,
                icons::GITHUB
            );
            out += &f.draw(
                &code.badge_label,
                badge.x + icons::SIZE + 6.,
                badge.y + 14.,
                14.,
                false,
                "#58a6ff",
            )?;
            out += "</a>";
            let panel = code.panel(b);
            out += &format!(
                "<g data-excerpt=\"true\"><rect x=\"{:.2}\" y=\"{:.2}\" width=\"{:.2}\" height=\"{:.2}\" rx=\"4\" fill=\"#161b22\" stroke=\"#30363d\"/>",
                panel.x, panel.y, panel.width, panel.height
            );
            for (i, line) in code.lines.iter().enumerate() {
                let y = panel.y + 20. + i as f64 * 21.;
                if line.continuation {
                    out += &format!(
                        "<path aria-hidden=\"true\" data-code-continuation=\"true\" d=\"M{:.2} {:.2}v4h6m-2 -2l2 2l-2 2\" fill=\"none\" stroke=\"#8b949e\"/>",
                        panel.x + 5.,
                        y - 8.
                    );
                }
                out += &f.draw_code(
                    &line.text,
                    &line.highlights,
                    panel.x + 6. + if line.continuation { 12. } else { 0. },
                    y,
                )?;
            }
            out += "</g>";
        }
        out += "</g>";
    }
    // Labels are painted last so routes cannot cut through their glyphs.
    for (edge, authored) in p.edges.iter().zip(&r.edges) {
        if let Some(b) = &edge.rect {
            let mut ids = authored.evidence_ids.clone();
            if ids.is_empty() {
                ids.extend(
                    r.nodes
                        .iter()
                        .filter(|n| n.id == authored.from || n.id == authored.to)
                        .flat_map(|n| n.inline_evidence().cloned()),
                );
            }
            let source = super::highlight::source_path(analysis, &ids);
            out += &edge.label.draw(f, b.x, b.y, source.as_deref())?;
        }
    }
    Ok(out + "</g></svg>\n")
}
